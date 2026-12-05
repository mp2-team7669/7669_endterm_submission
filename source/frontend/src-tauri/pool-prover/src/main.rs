use ark_bn254::{Bn254, Fr};
use ark_circom::{CircomReduction, WitnessCalculator, read_zkey};
use ark_groth16::{Groth16, prepare_verifying_key};
use ark_std::UniformRand;
use num_bigint::BigInt;
use rand::thread_rng;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::error::Error;
use std::io::{Cursor, Read};
use std::path::Path;
use std::time::Instant;
use wasmer::{Module, Store};
use zeroize::Zeroizing;

const MAX_WITNESS_BYTES: usize = 1024 * 1024;
const MAX_ARTIFACT_BYTES: usize = 32 * 1024 * 1024;

struct CircuitPins {
    wasm_sha256: &'static str,
    zkey_sha256: &'static str,
}

fn pins_for(circuit: &str) -> Result<CircuitPins, Box<dyn Error>> {
    match circuit {
        "deposit" => Ok(CircuitPins {
            wasm_sha256: "833e7b3c44a900a95496009a36284e11f57ba0385fab6b63f92075750817550a",
            zkey_sha256: "0e64b6d15ea540b3ab04d5596ab45d1ed6df0872e0261a850039372104837b30", // gitleaks:allow (public proving artifact SHA-256)
        }),
        "ragequit" => Ok(CircuitPins {
            wasm_sha256: "95108046f922d9cb08a1d4e42c88708af03233551a5e13a7118d7a6eff5d31c4",
            zkey_sha256: "3b0d2c3fdf26363be409dc4f01f5beb1c3cbc3b07a0c1ddb9e825e22e46d9bf4", // gitleaks:allow (public proving artifact SHA-256)
        }),
        "transact_1x1" => Ok(CircuitPins {
            wasm_sha256: "bd13ab4130320f095cdee83b42e27877fc6c17f18be3fbdfc55436d33689d262",
            zkey_sha256: "ba00dc63d1ef0b09a49dbf9348430362ef18dca5309ad5b6f06a896349c4c80a", // gitleaks:allow (public proving artifact SHA-256)
        }),
        _ => Err("Unsupported circuit".into()),
    }
}

fn read_pinned_artifact(path: &Path, expected_sha256: &str) -> Result<Vec<u8>, Box<dyn Error>> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() || meta.len() > MAX_ARTIFACT_BYTES as u64 {
        return Err(format!("Invalid artifact size for {}", path.display()).into());
    }
    let bytes = std::fs::read(path)?;
    let actual = hex::encode(Sha256::digest(&bytes));
    if actual != expected_sha256 {
        return Err(format!("Artifact digest mismatch for {}", path.display()).into());
    }
    Ok(bytes)
}

fn parse_input(value: &Value) -> Result<BigInt, Box<dyn Error>> {
    let value = value.as_str().ok_or("Expected a string witness input")?;
    match value.strip_prefix("0x") {
        Some(hex_str) => {
            BigInt::parse_bytes(hex_str.as_bytes(), 16).ok_or("Invalid hexadecimal input".into())
        }
        None => Ok(value.parse()?),
    }
}

fn parse_witness_inputs(raw: &[u8]) -> Result<HashMap<String, Vec<BigInt>>, Box<dyn Error>> {
    let parsed: HashMap<String, Value> = serde_json::from_slice(raw)?;
    parsed
        .into_iter()
        .map(|(key, value)| {
            let values = match value {
                Value::Array(values) => values.iter().map(parse_input).collect::<Result<_, _>>()?,
                value => vec![parse_input(&value)?],
            };
            Ok((key, values))
        })
        .collect()
}

fn read_stdin_witness() -> Result<Zeroizing<Vec<u8>>, Box<dyn Error>> {
    let mut buf = Zeroizing::new(Vec::with_capacity(8192));
    let mut stdin = std::io::stdin().take((MAX_WITNESS_BYTES + 1) as u64);
    stdin.read_to_end(&mut buf)?;
    if buf.len() > MAX_WITNESS_BYTES {
        return Err("Witness input exceeds maximum allowed size".into());
    }
    Ok(buf)
}

fn prove(artifacts: &Path, circuit: &str, witness_json: &[u8]) -> Result<Value, Box<dyn Error>> {
    let pins = pins_for(circuit)?;
    let zkey_bytes = read_pinned_artifact(&artifacts.join(format!("{circuit}.zkey")), pins.zkey_sha256)?;
    let wasm_bytes = read_pinned_artifact(&artifacts.join(format!("{circuit}.wasm")), pins.wasm_sha256)?;

    let started = Instant::now();
    let (key, matrices) = read_zkey(&mut Cursor::new(zkey_bytes))?;
    let mut store = Store::default();
    let module = Module::from_binary(&store, &wasm_bytes)?;
    let mut calculator = WitnessCalculator::from_module(&mut store, module)?;
    let inputs = parse_witness_inputs(witness_json)?;
    let assignment = calculator.calculate_witness_element::<Fr, _>(&mut store, inputs, true)?;

    let num_inputs = matrices.num_instance_variables;
    let num_constraints = matrices.num_constraints;
    let matrices = [matrices.a.into(), matrices.b.into(), matrices.c.into()];
    let mut rng = thread_rng();
    let proof = Groth16::<Bn254, CircomReduction>::create_proof_with_reduction_and_matrices(
        &key,
        Fr::rand(&mut rng),
        Fr::rand(&mut rng),
        &matrices,
        num_inputs,
        num_constraints,
        &assignment,
    )?;
    let public = &assignment[1..num_inputs];
    let vk = prepare_verifying_key(&key.vk);
    if !Groth16::<Bn254>::verify_proof(&vk, &proof, public)? {
        return Err("Fresh proof failed local verification".into());
    }
    Ok(json!({
        "circuit": circuit,
        "elapsedMs": started.elapsed().as_millis(),
        "pA": [proof.a.x.to_string(), proof.a.y.to_string()],
        "pB": [
            [proof.b.x.c1.to_string(), proof.b.x.c0.to_string()],
            [proof.b.y.c1.to_string(), proof.b.y.c0.to_string()]
        ],
        "pC": [proof.c.x.to_string(), proof.c.y.to_string()],
        "publicSignals": public.iter().map(ToString::to_string).collect::<Vec<_>>(),
    }))
}

fn main() -> Result<(), Box<dyn Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let [artifacts, circuit] = args.as_slice() else {
        return Err("Usage: paws-pool-prover ARTIFACT_DIR CIRCUIT (witness JSON via stdin)".into());
    };
    let witness = read_stdin_witness()?;
    let output = prove(Path::new(artifacts), circuit, witness.as_ref())?;
    println!("{output}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn rejects_unsupported_circuit_and_tampered_artifact() {
        assert!(pins_for("unknown").is_err());
        let dir = std::env::temp_dir().join(format!("paws-prover-pin-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("deposit.zkey"), b"not a zkey").unwrap();
        fs::write(dir.join("deposit.wasm"), b"not a wasm").unwrap();
        let err = prove(&dir, "deposit", b"{}").unwrap_err().to_string();
        assert!(err.contains("Artifact digest mismatch"));
        let _ = fs::remove_dir_all(&dir);
    }
}
