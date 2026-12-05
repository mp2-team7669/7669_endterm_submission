#[cfg(test)]
#[path = "pool_prover/tests.rs"]
mod tests;

use alloy_primitives::U256;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::pool_tx::{DepositProof, RagequitProof};
use super::pool_withdrawal::PublicProof;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Circuit {
    Deposit,
    Ragequit,
    Transact1x1,
}

impl Circuit {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Deposit => "deposit",
            Self::Ragequit => "ragequit",
            Self::Transact1x1 => "transact_1x1",
        }
    }

    pub(crate) fn pins(self) -> (&'static str, &'static str) {
        match self {
            Self::Deposit => (
                "833e7b3c44a900a95496009a36284e11f57ba0385fab6b63f92075750817550a",
                "0e64b6d15ea540b3ab04d5596ab45d1ed6df0872e0261a850039372104837b30",
            ),
            Self::Ragequit => (
                "95108046f922d9cb08a1d4e42c88708af03233551a5e13a7118d7a6eff5d31c4",
                "3b0d2c3fdf26363be409dc4f01f5beb1c3cbc3b07a0c1ddb9e825e22e46d9bf4",
            ),
            Self::Transact1x1 => (
                "bd13ab4130320f095cdee83b42e27877fc6c17f18be3fbdfc55436d33689d262",
                "ba00dc63d1ef0b09a49dbf9348430362ef18dca5309ad5b6f06a896349c4c80a",
            ),
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ProverError {
    #[error("The local Rust pool prover binary was not found.")]
    BinaryMissing,
    #[error("The circuit artifacts for {0} are missing or do not match pinned SHA-256 digests.")]
    ArtifactDigest(&'static str),
    #[error("The local Rust pool prover failed: {0}")]
    Failed(String),
    #[error("The local Rust pool prover returned malformed output.")]
    Malformed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProverJson {
    p_a: [U256; 2],
    p_b: [[U256; 2]; 2],
    p_c: [U256; 2],
    public_signals: Vec<U256>,
}

fn prover_binary_name() -> &'static str {
    if cfg!(windows) {
        "paws-pool-prover.exe"
    } else {
        "paws-pool-prover"
    }
}

pub(crate) fn resolve_prover_binary() -> Result<PathBuf, ProverError> {
    if let Some(env_path) = std::env::var_os("PAWS_POOL_PROVER")
        && !env_path.is_empty()
    {
        let p = PathBuf::from(env_path);
        return if p.is_file() {
            Ok(p)
        } else {
            Err(ProverError::BinaryMissing)
        };
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join(prover_binary_name());
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    let manifest_rel = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("pool-prover/target/release")
        .join(prover_binary_name());
    if manifest_rel.is_file() {
        return Ok(manifest_rel);
    }
    let manifest_debug = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("pool-prover/target/debug")
        .join(prover_binary_name());
    if manifest_debug.is_file() {
        return Ok(manifest_debug);
    }
    Err(ProverError::BinaryMissing)
}

pub(crate) fn verify_artifacts(artifacts_dir: &Path, circuit: Circuit) -> Result<(), ProverError> {
    let name = circuit.as_str();
    let (wasm_pin, zkey_pin) = circuit.pins();
    for (ext, pin) in [("wasm", wasm_pin), ("zkey", zkey_pin)] {
        let path = artifacts_dir.join(format!("{name}.{ext}"));
        let bytes = std::fs::read(&path).map_err(|_| ProverError::ArtifactDigest(name))?;
        let digest = hex::encode(Sha256::digest(&bytes));
        if digest != pin {
            return Err(ProverError::ArtifactDigest(name));
        }
    }
    Ok(())
}

pub(crate) fn run_prover_stdout(
    artifacts_dir: &Path,
    circuit: Circuit,
    witness_json: &[u8],
) -> Result<Vec<u8>, ProverError> {
    verify_artifacts(artifacts_dir, circuit)?;
    let bin = resolve_prover_binary()?;
    let mut child = Command::new(bin)
        .arg(artifacts_dir)
        .arg(circuit.as_str())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| ProverError::Failed(error.to_string()))?;

    let write_res = if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(witness_json)
    } else {
        Ok(())
    };
    let output = child
        .wait_with_output()
        .map_err(|error| ProverError::Failed(error.to_string()))?;
    if write_res.is_err() || !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(ProverError::Failed(if stderr.is_empty() {
            "non-zero prover exit status".to_owned()
        } else {
            stderr
        }));
    }
    Ok(output.stdout)
}

pub(crate) fn prove_deposit(
    artifacts_dir: &Path,
    witness_json: &[u8],
) -> Result<DepositProof, ProverError> {
    let stdout = run_prover_stdout(artifacts_dir, Circuit::Deposit, witness_json)?;
    let parsed: ProverJson = serde_json::from_slice(&stdout).map_err(|_| ProverError::Malformed)?;
    let pub_signals: [U256; 4] = parsed
        .public_signals
        .try_into()
        .map_err(|_| ProverError::Malformed)?;
    Ok(DepositProof {
        pA: parsed.p_a,
        pB: parsed.p_b,
        pC: parsed.p_c,
        pubSignals: pub_signals,
    })
}

pub(crate) fn prove_transact_1x1(
    artifacts_dir: &Path,
    witness_json: &[u8],
) -> Result<PublicProof, ProverError> {
    let stdout = run_prover_stdout(artifacts_dir, Circuit::Transact1x1, witness_json)?;
    serde_json::from_slice(&stdout).map_err(|_| ProverError::Malformed)
}

pub(crate) fn prove_ragequit(
    artifacts_dir: &Path,
    witness_json: &[u8],
) -> Result<RagequitProof, ProverError> {
    let stdout = run_prover_stdout(artifacts_dir, Circuit::Ragequit, witness_json)?;
    let parsed: ProverJson = serde_json::from_slice(&stdout).map_err(|_| ProverError::Malformed)?;
    let pub_signals: [U256; 7] = parsed
        .public_signals
        .try_into()
        .map_err(|_| ProverError::Malformed)?;
    Ok(RagequitProof {
        pA: parsed.p_a,
        pB: parsed.p_b,
        pC: parsed.p_c,
        pubSignals: pub_signals,
    })
}
