use super::*;

#[test]
fn refuses_missing_or_tampered_artifacts_before_spawning_prover() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("deposit.wasm"), b"fake wasm").unwrap();
    std::fs::write(dir.path().join("deposit.zkey"), b"fake zkey").unwrap();
    let err = run_prover_stdout(dir.path(), Circuit::Deposit, b"{}").unwrap_err();
    assert!(matches!(err, ProverError::ArtifactDigest("deposit")));
}
