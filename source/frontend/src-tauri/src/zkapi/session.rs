//! One connection's payment, protocol v1 §4 and §7. `prove` turns the note into a credential for one signed offer
//! and saves the pending journal before the credential is returned (so before it can leave this computer).
//! `settle` installs the operator's successor only if zkAPI's checks (S1-S6) pass and its charge is one this client
//! can account for from what it saw; anything else marks the note withheld, and no connection is proved from it again.

use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use zkapi_browser::{BrowserWalletConfig, CompleteResponseArgs, PrepareRequestArgs, TreeSnapshot};
use zkapi_proof::compact::RequestProver;
use zkapi_types::wire::RequestResponseV2;

use super::billing::{Seen, Shape, Terms};
use super::journal::{JournalError, PendingRequest, Store};
use super::offer::Offer;
use super::payload::{self, PayloadError};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SessionError {
    #[error(transparent)]
    Journal(#[from] JournalError),
    #[error(transparent)]
    Payload(#[from] PayloadError),
    #[error("there is no zkAPI note yet: deposit first")]
    NoNote,
    #[error("the zkAPI note is withheld ({0}); leave it with an escape")]
    Withheld(String),
    #[error("the zkAPI note is being withdrawn")]
    Exiting,
    #[error("the last connection's successor isn't installed yet")]
    Unsettled,
    #[error("there is no connection waiting for a successor")]
    NothingPending,
    #[error("the successor is for another connection")]
    OtherConnection,
    #[error(
        "that connection may have reached the node (a reply came on it, or it closed under a minute ago)"
    )]
    MayBeReserved,
    #[error("the proving key is not the deployment's")]
    ProvingKey,
    #[error("zkAPI refused: {0}")]
    Zkapi(String),
}

/// What Node carries to the node: the proof and its public inputs (`ApiRequestV2` as JSON, no secret), the setup
/// nonce, and the connection's budget.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    pub nonce_c: String,
    pub request: String,
    pub budget_gwei: u128,
}

/// One request on the connection as the transport saw it (kept in the journal until its successor is installed).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SeenRequest {
    pub model: String,
    pub max_tokens: u128,
    pub body_len: u128,
    pub seen: Seen,
}

/// How a successor was installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settled {
    /// The node settled what the connection used (`measured`, `clamped` or `unissued`).
    Charged(u128),
    /// The connection's records were lost (this computer crashed while it was open): zkAPI's checks passed and the
    /// charge is within the budget, but this client can't account for it. Shown to the user.
    Unaccounted(u128),
    /// The node never settled and serverd charged the whole budget (`worst_case`). Protocol v1 accepts it; it is
    /// shown to the user. Protocol v2's checkpoints make it tamper evidence (protocol-v2-proposal.md).
    NodeFailed(u128),
}

/// The request prover, only from the proving key file the deployment pins.
pub fn load_prover(bytes: &[u8], expected_sha256: &str) -> Result<RequestProver, SessionError> {
    if !hex::encode(Sha256::digest(bytes)).eq_ignore_ascii_case(expected_sha256) {
        return Err(SessionError::ProvingKey);
    }
    zkapi_browser::load_request_prover(bytes).map_err(|e| SessionError::Zkapi(format!("{e:#}")))
}

/// A credential for `offer`, proved from the journal's note against the indexer's `snapshot`.
pub fn prove(
    store: &Store,
    config: &BrowserWalletConfig,
    node_pubkey: &str,
    prover: &RequestProver,
    offer: &Offer,
    snapshot: TreeSnapshot,
    now_ms: u64,
) -> Result<Credential, SessionError> {
    let mut j = store.load()?;
    let state = ready(&j)?;
    let mut nonce = [0u8; 32];
    OsRng.fill_bytes(&mut nonce);
    let nonce_c = hex::encode(nonce);
    let path = zkapi_browser::tree_path(snapshot, state.note_id, true)
        .map_err(|e| SessionError::Zkapi(format!("{e:#}")))?;
    let prepared = zkapi_browser::prepare_request_with_prover(
        config,
        &state,
        PrepareRequestArgs {
            payload: payload::session(node_pubkey, &offer.sig, &nonce_c)?,
            active_root: path.active_root,
            merkle_siblings: path.siblings,
            client_request_id: nonce_c.clone(),
            request_time: now_ms / 1000,
            created_at_ms: now_ms,
        },
        prover,
    )
    .map_err(|e| SessionError::Zkapi(format!("{e:#}")))?;
    let budget_gwei = prepared.request.public_inputs.solvency_bound;
    let request =
        serde_json::to_string(&prepared.request).map_err(|e| SessionError::Zkapi(e.to_string()))?;
    j.state = Some(prepared.state);
    j.pending = Some(PendingRequest {
        journal: prepared.journal,
        nonce_c: nonce_c.clone(),
        budget_gwei,
        context_lengths: offer.context_lengths.clone(),
        records: None,
        closed_at_ms: None,
    });
    store.save(&j)?;
    Ok(Credential {
        nonce_c,
        request,
        budget_gwei,
    })
}

/// The note a new connection can be proved from: one that exists, isn't withheld or exiting, and has no unsettled
/// connection.
fn ready(j: &super::journal::Journal) -> Result<zkapi_browser::BrowserNoteState, SessionError> {
    if let Some(why) = &j.withheld {
        return Err(SessionError::Withheld(why.clone()));
    }
    if j.escape.is_some() {
        return Err(SessionError::Exiting);
    }
    if j.pending.is_some() {
        return Err(SessionError::Unsettled);
    }
    j.state.clone().ok_or(SessionError::NoNote)
}

/// Keeps what the transport saw on the pending connection, once it closed: settlement is priced from it.
pub fn record(
    store: &Store,
    nonce_c: &str,
    requests: Vec<SeenRequest>,
    now_ms: u64,
) -> Result<(), SessionError> {
    let mut j = store.load()?;
    let held = match (&mut j.pending, &mut j.forgotten) {
        (Some(p), _) if p.nonce_c == nonce_c => p,
        (_, Some(f)) if f.nonce_c == nonce_c => f,
        (None, None) => return Err(SessionError::NothingPending),
        _ => return Err(SessionError::OtherConnection),
    };
    held.records = Some(requests);
    held.closed_at_ms = Some(now_ms);
    store.save(&j)?;
    Ok(())
}

/// How long after a connection closed with no reply serverd may still reserve its nullifier: the node's reserve
/// call can be in flight when the driver dies. After it, serverd's 404 is final.
pub const RESERVE_GRACE_MS: u64 = 60_000;

/// Whether serverd's 404 for this credential's nullifier proves nothing was spent, so it may be dropped:
/// - not closed here (no records): the process that held it ended with it open;
/// - closed with no reply seen on it, at least `RESERVE_GRACE_MS` ago: its driver died before the node reserved
///   anything (a setup cut by Tor, a timeout, a kill). The route records the request it tried even when the driver
///   never read it (`Seen::Unknown`), so "no reply" is the test, not "no request". Without this, such a note waited
///   forever for a successor serverd never signs ("the last zkAPI connection's successor isn't ready yet").
///
/// A connection that answered a request had reached the node, so its 404 is never trusted.
pub fn forgettable(p: &PendingRequest, now_ms: u64) -> bool {
    match &p.records {
        None => true,
        Some(r) if r.iter().all(|q| q.seen == Seen::Unknown) => p
            .closed_at_ms
            .is_none_or(|t| now_ms.saturating_sub(t) >= RESERVE_GRACE_MS),
        Some(_) => false,
    }
}

/// Protocol v1 §4, recovery: serverd never reserved the pending credential's nullifier (404), so nothing was spent;
/// drop it, and the next connection is proved from the same state (zkAPI recorded only the budget in it).
pub fn forget_unreserved(store: &Store, nonce_c: &str, now_ms: u64) -> Result<(), SessionError> {
    let mut j = store.load()?;
    match &j.pending {
        Some(p) if p.nonce_c == nonce_c && !forgettable(p, now_ms) => {
            Err(SessionError::MayBeReserved)
        }
        Some(p) if p.nonce_c == nonce_c => {
            j.forgotten = j.pending.take();
            store.save(&j)?;
            Ok(())
        }
        Some(_) => Err(SessionError::OtherConnection),
        None => Err(SessionError::NothingPending),
    }
}

/// Installs the operator's successor for the pending connection, or marks the note withheld. A successor for the
/// forgotten credential is taken too while it spends the same note state (same nullifier): that credential reached
/// the node after all, and the pending one can then never be reserved.
pub fn settle(
    store: &Store,
    config: &BrowserWalletConfig,
    terms: &Terms,
    response: RequestResponseV2,
) -> Result<Settled, SessionError> {
    let mut j = store.load()?;
    let id = &response.client_request_id;
    let request = match (&j.pending, &j.forgotten) {
        (Some(p), _) if &p.nonce_c == id => p.clone(),
        (p, Some(f))
            if &f.nonce_c == id
                && p.as_ref()
                    .is_none_or(|p| p.journal.nullifier == f.journal.nullifier) =>
        {
            f.clone()
        }
        (None, None) => return Err(SessionError::NothingPending),
        _ => return Err(SessionError::OtherConnection),
    };
    let state = j.state.clone().ok_or(SessionError::NoNote)?;
    match verdict(config, terms, &request, state, response) {
        Ok((next, settled)) => {
            j.state = Some(next);
            j.pending = None;
            j.forgotten = None;
            store.save(&j)?;
            Ok(settled)
        }
        Err(why) => {
            j.withheld = Some(why.clone());
            store.save(&j)?;
            Err(SessionError::Withheld(why))
        }
    }
}

fn verdict(
    config: &BrowserWalletConfig,
    terms: &Terms,
    pending: &PendingRequest,
    state: zkapi_browser::BrowserNoteState,
    response: RequestResponseV2,
) -> Result<(zkapi_browser::BrowserNoteState, Settled), String> {
    let charge = response.charge_applied;
    let basis = serde_json::from_str::<serde_json::Value>(&response.response_payload)
        .ok()
        .and_then(|v| v["charge_basis"].as_str().map(str::to_owned))
        .ok_or("the successor names no charge basis")?;
    let next = zkapi_browser::complete_response(
        config,
        CompleteResponseArgs {
            state,
            journal: pending.journal.clone(),
            response,
        },
    )
    .map_err(|e| format!("the successor failed zkAPI's checks: {e:#}"))?;
    let Some(requests) = &pending.records else {
        // Records lost to a crash: zkAPI's checks (charge at most the budget) are all that bound it, as in the
        // reference client.
        return match basis.as_str() {
            "measured" | "clamped" | "unissued" => Ok((next, Settled::Unaccounted(charge))),
            "worst_case" if charge == pending.budget_gwei => {
                Ok((next, Settled::NodeFailed(charge)))
            }
            _ => Err(format!(
                "the successor names an unknown charge basis ({basis})"
            )),
        };
    };
    let mut ranges = Vec::with_capacity(requests.len());
    for r in requests {
        let context = *pending
            .context_lengths
            .get(&r.model)
            .ok_or("a request named a model without a signed context length")?;
        ranges.push(terms.request(
            Shape {
                context_length: context,
                max_tokens: r.max_tokens,
                body_len: r.body_len,
            },
            r.seen,
        ));
    }
    let total = terms.connection(pending.budget_gwei, &ranges);
    // Up to the most this client can account for. Less is never refused: an undercharge can't hurt the client, and
    // an honest node charges below this client's lower bound when it refused or never released a request this client
    // counted (an `unissued` connection with requests sent would otherwise be withheld).
    let settled = match basis.as_str() {
        "measured" | "clamped" if charge <= total.hi => Settled::Charged(charge),
        "unissued" if charge == 0 => Settled::Charged(0),
        "worst_case" if charge == pending.budget_gwei => Settled::NodeFailed(charge),
        _ => {
            return Err(format!(
                "the successor charges {charge} gwei ({basis}); what this client saw costs {}..={} gwei",
                total.lo, total.hi
            ));
        }
    };
    Ok((next, settled))
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;
    use crate::zkapi::journal::Journal;
    use std::collections::BTreeMap;
    use zkapi_browser::{BrowserNoteState, ConfirmDepositArgs, PendingRequestJournal};
    use zkapi_proof::compact::{rerandomize, server_update};
    use zkapi_proof::dev::DevDeployment;
    use zkapi_types::wire::{ApiRequestV2, CurvePointWire, Groth16ProofWire, ProofBackendWire};
    use zkapi_types::{
        Felt252, RequestPublicInputsV2, canonical_payload_hash, canonical_response_hash,
    };

    const BUDGET: u128 = 100_000;
    const DEPOSIT: u128 = 2_000_000;
    /// The clock of every operation in these tests, in ms.
    const NOW: u64 = 1_000_000;
    const NONCE: &str = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";

    /// zkAPI's published development deployment (test keys), with the ZKRoutstr cap.
    fn dev() -> DevDeployment {
        DevDeployment::new(11_155_111, Felt252::from_u64(99))
    }
    fn config_for(d: &DevDeployment) -> BrowserWalletConfig {
        BrowserWalletConfig {
            protocol_version: 2,
            chain_id: d.chain_id,
            contract_address: d.contract_address,
            request_charge_cap: BUDGET,
            policy_charge_cap: BUDGET,
            policy_enabled: false,
            state_signing_key: d.state_key(),
            clearance_signing_key: d.clearance_key(),
        }
    }
    fn terms() -> Terms {
        crate::zkapi::pins::pins().unwrap().terms
    }
    fn offer() -> Offer {
        Offer {
            sig: "ab".repeat(64),
            context_lengths: BTreeMap::from([("glm-5.3-flash".into(), 1_048_576)]),
            upstream_models: BTreeMap::new(),
        }
    }
    fn genesis(config: &BrowserWalletConfig) -> BrowserNoteState {
        let args = ConfirmDepositArgs {
            secret: Felt252::from_u64(42),
            note_id: 3,
            amount: DEPOSIT,
            expiry_ts: 1_900_000_000,
        };
        BrowserNoteState {
            bound_at_state: BUDGET,
            ..zkapi_browser::confirm_deposit(config, args).unwrap()
        }
    }
    /// The journal `prepare_request` writes for a connection at `state` (the proof itself doesn't matter to S1-S6;
    /// as zkAPI's own tests build it).
    fn journal_at(config: &BrowserWalletConfig, state: &BrowserNoteState) -> PendingRequestJournal {
        let nullifier = zkapi_browser::withdrawal_nullifier(state);
        let payload_hash = canonical_payload_hash(b"payload");
        PendingRequestJournal {
            exists: true,
            client_request_id: NONCE.into(),
            nullifier,
            payload_hash,
            user_rerandomization: Felt252::from_u64(31),
            created_at_ms: 1,
            prepared_request: ApiRequestV2 {
                client_request_id: NONCE.into(),
                payload: "payload".into(),
                payload_hash,
                public_inputs: RequestPublicInputsV2 {
                    protocol_version: state.protocol_version,
                    chain_id: state.chain_id,
                    contract_address: state.contract_address,
                    active_root: Felt252::from_u64(5),
                    state_signing_key_x: config.state_signing_key.x,
                    state_signing_key_y: config.state_signing_key.y,
                    request_time: 1_800_000_000,
                    solvency_bound: BUDGET,
                    request_nullifier: nullifier,
                    authorization_tag: Felt252::from_u64(6),
                    anonymous_commitment_x: Felt252::ZERO,
                    anonymous_commitment_y: Felt252::ONE,
                },
                proof: Groth16ProofWire {
                    backend: ProofBackendWire::Groth16Bn254,
                    proof: String::new(),
                },
            },
        }
    }
    /// A store holding a note with a connection waiting for its successor.
    fn pending_store(
        dir: &std::path::Path,
        config: &BrowserWalletConfig,
    ) -> (Store, BrowserNoteState, PendingRequestJournal) {
        let store = Store::new(&dir.join("w.journal"), &[7; 32], "w", "dep").unwrap();
        let state = genesis(config);
        let journal = journal_at(config, &state);
        let pending = PendingRequest {
            journal: journal.clone(),
            nonce_c: NONCE.into(),
            budget_gwei: BUDGET,
            context_lengths: offer().context_lengths,
            records: Some(seen()),
            closed_at_ms: Some(NOW),
        };
        store
            .save(&Journal {
                state: Some(state.clone()),
                pending: Some(pending),
                ..Journal::default()
            })
            .unwrap();
        (store, state, journal)
    }
    /// The pending connection as when its process ended with it open (no records).
    fn still_open(store: &Store) {
        let mut j = store.load().unwrap();
        let p = j.pending.as_mut().unwrap();
        p.records = None;
        p.closed_at_ms = None;
        store.save(&j).unwrap();
    }
    /// serverd's successor for the connection, signed by `signer`, with this charge and basis.
    fn successor(
        signer: &DevDeployment,
        state: &BrowserNoteState,
        journal: &PendingRequestJournal,
        charge: u128,
        basis: &str,
    ) -> RequestResponseV2 {
        let current = CurvePointWire {
            x: state.current_commitment_x,
            y: state.current_commitment_y,
        };
        let delta = Felt252::from_u64(77);
        let next = server_update(
            &rerandomize(&current, &journal.user_rerandomization).unwrap(),
            charge,
            &delta,
        )
        .unwrap();
        let anchor = zkapi_core::v2::next_anchor(&journal.nullifier);
        let payload = serde_json::json!({"type": "routstr_confidential_session_settlement", "charge_basis": basis, "charge_gwei": charge}).to_string();
        RequestResponseV2 {
            status: "finalized".into(),
            client_request_id: NONCE.into(),
            request_nullifier: journal.nullifier,
            response_code: 200,
            response_hash: canonical_response_hash(payload.as_bytes()),
            response_payload: payload,
            charge_applied: charge,
            next_anchor: anchor,
            blind_delta_srv: delta,
            next_state_signature: signer.sign_state(&next, &anchor),
            next_commitment: next,
            policy_reason_code: None,
            policy_evidence_hash: None,
        }
    }
    /// Two requests: one answered with usage (17 gwei), one lost (0..=446): with the fee, 67..=513.
    fn seen() -> Vec<SeenRequest> {
        let r = |seen| SeenRequest {
            model: "glm-5.3-flash".into(),
            max_tokens: 2000,
            body_len: 2400,
            seen,
        };
        vec![r(Seen::Ok(Some((27, 91)))), r(Seen::Unknown)]
    }

    #[test]
    fn installs_a_successor_whose_charge_this_client_can_account_for() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        let got = settle(
            &store,
            &config,
            &terms(),
            successor(&d, &state, &journal, 513, "measured"),
        );
        assert_eq!(got, Ok(Settled::Charged(513)));
        let j = store.load().unwrap();
        assert!(j.pending.is_none() && j.withheld.is_none());
        assert_eq!(j.state.unwrap().current_balance, DEPOSIT - 513);
    }

    #[test]
    fn an_overcharge_or_a_wrong_basis_withholds_the_note() {
        let d = dev();
        let config = config_for(&d);
        for (charge, basis) in [
            (514, "measured"),
            (1, "unissued"),
            (99_999, "worst_case"),
            (67, "free"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (store, state, journal) = pending_store(dir.path(), &config);
            let got = settle(
                &store,
                &config,
                &terms(),
                successor(&d, &state, &journal, charge, basis),
            );
            assert!(
                matches!(got, Err(SessionError::Withheld(_))),
                "{basis} {charge}: {got:?}"
            );
            let j = store.load().unwrap();
            assert!(
                j.withheld.is_some() && j.pending.is_some(),
                "the state stays, marked"
            );
            assert!(
                matches!(ready(&j), Err(SessionError::Withheld(_))),
                "no connection is proved from it"
            );
        }
    }

    #[test]
    fn a_successor_another_key_signed_is_refused_by_zkapi_and_withholds() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_for(&dev());
        let (store, state, journal) = pending_store(dir.path(), &config);
        let impostor = DevDeployment::new(11_155_111, Felt252::from_u64(100));
        let got = settle(
            &store,
            &config,
            &terms(),
            successor(&impostor, &state, &journal, 67, "measured"),
        );
        let Err(SessionError::Withheld(why)) = got else {
            panic!("{got:?}")
        };
        assert!(
            why.starts_with("the successor failed zkAPI's checks"),
            "{why}"
        );
    }

    #[test]
    fn an_undercharge_is_accepted_even_below_what_this_client_counted() {
        // The node refused or never released the requests this client sent: unissued, 0; or measured below `lo`.
        for (charge, basis) in [(0, "unissued"), (50, "measured")] {
            let dir = tempfile::tempdir().unwrap();
            let (d, config) = (dev(), config_for(&dev()));
            let (store, state, journal) = pending_store(dir.path(), &config);
            let got = settle(
                &store,
                &config,
                &terms(),
                successor(&d, &state, &journal, charge, basis),
            );
            assert_eq!(got, Ok(Settled::Charged(charge)), "{basis} {charge}");
        }
    }

    #[test]
    fn the_whole_budget_is_accepted_only_as_a_node_failure_under_v1() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        let got = settle(
            &store,
            &config,
            &terms(),
            successor(&d, &state, &journal, BUDGET, "worst_case"),
        );
        assert_eq!(got, Ok(Settled::NodeFailed(BUDGET)));
    }

    #[test]
    fn another_connections_successor_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        let mut other = successor(&d, &state, &journal, 67, "measured");
        other.client_request_id = "ef".repeat(32);
        assert_eq!(
            settle(&store, &config, &terms(), other),
            Err(SessionError::OtherConnection)
        );
        let j = store.load().unwrap();
        assert!(j.withheld.is_none() && j.pending.is_some());
    }

    #[test]
    fn records_kept_at_close_price_the_settlement() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        // Only the first request was seen this time: 50 + 17 exactly.
        record(&store, NONCE, seen()[..1].to_vec(), NOW).unwrap();
        let over = settle(
            &store,
            &config,
            &terms(),
            successor(&d, &state, &journal, 68, "measured"),
        );
        assert!(matches!(over, Err(SessionError::Withheld(_))), "{over:?}");
        assert_eq!(
            record(&store, &"ef".repeat(32), seen(), NOW),
            Err(SessionError::OtherConnection)
        );
    }

    #[test]
    fn a_crash_that_lost_the_records_settles_unaccounted_within_the_budget() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        let mut j = store.load().unwrap();
        j.pending.as_mut().unwrap().records = None;
        store.save(&j).unwrap();
        let got = settle(
            &store,
            &config,
            &terms(),
            successor(&d, &state, &journal, 900, "measured"),
        );
        assert_eq!(got, Ok(Settled::Unaccounted(900)));
    }

    #[test]
    fn an_unreserved_credential_is_dropped_and_the_note_is_ready_again() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_for(&dev());
        let (store, _, _) = pending_store(dir.path(), &config);
        assert_eq!(
            forget_unreserved(&store, &"ef".repeat(32), NOW),
            Err(SessionError::OtherConnection)
        );
        still_open(&store);
        forget_unreserved(&store, NONCE, NOW).unwrap();
        assert!(ready(&store.load().unwrap()).is_ok());
    }

    /// The stuck note reproduced live (2026-12-04, zkapi-repro/repro_stuck_note.py): the driver died before the node
    /// reserved anything, so the connection closed with no request and serverd answers 404. It is kept for the
    /// reserve grace (a reserve call may still be in flight), then dropped, and the note is ready again.
    #[test]
    fn a_connection_closed_before_the_node_reserved_it_is_dropped_after_the_grace() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_for(&dev());
        let (store, _, _) = pending_store(dir.path(), &config);
        still_open(&store);
        // As the route records it: the request it tried, never read by the dead driver, so no reply.
        record(&store, NONCE, seen()[1..].to_vec(), NOW).unwrap();
        let p = store.load().unwrap().pending.unwrap();
        let early = NOW + RESERVE_GRACE_MS - 1;
        assert!(!forgettable(&p, early));
        assert_eq!(
            forget_unreserved(&store, NONCE, early),
            Err(SessionError::MayBeReserved)
        );
        assert!(forgettable(&p, NOW + RESERVE_GRACE_MS));
        forget_unreserved(&store, NONCE, NOW + RESERVE_GRACE_MS).unwrap();
        assert!(ready(&store.load().unwrap()).is_ok());
    }

    /// A connection that answered a request had reached the node: serverd's 404 for it is never "nothing spent".
    #[test]
    fn a_connection_that_answered_is_never_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_for(&dev());
        let (store, _, _) = pending_store(dir.path(), &config);
        let later = NOW + 10 * RESERVE_GRACE_MS;
        assert!(!forgettable(&store.load().unwrap().pending.unwrap(), later));
        assert_eq!(
            forget_unreserved(&store, NONCE, later),
            Err(SessionError::MayBeReserved)
        );
        assert!(store.load().unwrap().pending.is_some());
    }

    /// A close saved by a build without `closed_at_ms` is at least as old as this process: past the grace.
    #[test]
    fn a_close_saved_before_the_close_time_was_kept_counts_as_old() {
        let dir = tempfile::tempdir().unwrap();
        let config = config_for(&dev());
        let (store, _, _) = pending_store(dir.path(), &config);
        let mut j = store.load().unwrap();
        let p = j.pending.as_mut().unwrap();
        // Note #13 as the reproduction left it: the one request the route tried, no reply, no close time.
        p.records = Some(seen()[1..].to_vec());
        p.closed_at_ms = None;
        store.save(&j).unwrap();
        forget_unreserved(&store, NONCE, NOW).unwrap();
        assert!(ready(&store.load().unwrap()).is_ok());
    }

    /// The race behind "the successor is for another connection": A was dropped on serverd's 404, B proved from the
    /// same state, and then A reached the node after all. A's records and successor are still taken (B can never be
    /// reserved: A holds the nullifier), and the note is ready again.
    #[test]
    fn a_forgotten_credential_that_reached_the_node_still_settles() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        still_open(&store);
        forget_unreserved(&store, NONCE, NOW).unwrap();
        let mut j = store.load().unwrap();
        let mut b = j.forgotten.clone().unwrap();
        b.nonce_c = "ef".repeat(32);
        b.journal.client_request_id = b.nonce_c.clone();
        b.journal.user_rerandomization = Felt252::from_u64(32);
        b.records = None;
        j.pending = Some(b);
        store.save(&j).unwrap();

        record(&store, NONCE, seen(), NOW).unwrap();
        let mut stranger = successor(&d, &state, &journal, 67, "measured");
        stranger.client_request_id = "12".repeat(32);
        assert_eq!(
            settle(&store, &config, &terms(), stranger),
            Err(SessionError::OtherConnection)
        );
        let got = settle(
            &store,
            &config,
            &terms(),
            successor(&d, &state, &journal, 513, "measured"),
        );
        assert_eq!(got, Ok(Settled::Charged(513)));
        let j = store.load().unwrap();
        assert!(j.pending.is_none() && j.forgotten.is_none() && j.withheld.is_none());
        assert_eq!(j.state.unwrap().current_balance, DEPOSIT - 513);
    }

    #[test]
    fn a_forgotten_credential_of_another_note_state_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (d, config) = (dev(), config_for(&dev()));
        let (store, state, journal) = pending_store(dir.path(), &config);
        still_open(&store);
        forget_unreserved(&store, NONCE, NOW).unwrap();
        let mut j = store.load().unwrap();
        let mut b = j.forgotten.clone().unwrap();
        b.nonce_c = "ef".repeat(32);
        b.journal.nullifier = Felt252::from_u64(1234);
        j.pending = Some(b);
        store.save(&j).unwrap();
        assert_eq!(
            settle(
                &store,
                &config,
                &terms(),
                successor(&d, &state, &journal, 67, "measured")
            ),
            Err(SessionError::OtherConnection)
        );
        assert!(store.load().unwrap().withheld.is_none());
    }

    #[test]
    fn proves_only_from_a_settled_note() {
        assert_eq!(
            ready(&Journal::default()).unwrap_err(),
            SessionError::NoNote
        );
        let config = config_for(&dev());
        let dir = tempfile::tempdir().unwrap();
        let (store, _, _) = pending_store(dir.path(), &config);
        assert_eq!(
            ready(&store.load().unwrap()).unwrap_err(),
            SessionError::Unsettled
        );
    }

    #[test]
    fn refuses_a_proving_key_that_is_not_the_deployments() {
        assert!(matches!(
            load_prover(b"not a key", &"00".repeat(32)),
            Err(SessionError::ProvingKey)
        ));
    }

    /// A real proof with the deployment's proving key (fetched by `node backend/scripts/fetch-zkapi.mjs`, 4.7 MB,
    /// gitignored), verified with its verifying key.
    #[test]
    #[ignore = "needs the proving key: node backend/scripts/fetch-zkapi.mjs"]
    fn proves_a_credential_the_deployment_verifies() {
        let pins = crate::zkapi::pins::pins().unwrap();
        let keys =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../backend/native/zkapi");
        let prover = load_prover(
            &std::fs::read(keys.join("request.pk")).unwrap(),
            &pins.deployment.request_proving_key_sha256,
        )
        .unwrap();
        let config = pins.wallet_config().unwrap();
        let secret = zkapi_browser::generate_deposit_params().secret;
        let args = ConfirmDepositArgs {
            secret,
            note_id: 0,
            amount: DEPOSIT,
            expiry_ts: 1_900_000_000,
        };
        let note = zkapi_browser::confirm_deposit(&config, args).unwrap();
        let mut tree = zkapi_core::merkle::MerkleTree::new();
        tree.set_leaf(0, zkapi_browser::note_leaf(&note));
        let snapshot = TreeSnapshot {
            root: tree.root(),
            next_note_id: 1,
            leaves: vec![zkapi_browser::note_leaf(&note)],
        };
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(&dir.path().join("w.journal"), &[7; 32], "w", "dep").unwrap();
        store
            .save(&Journal {
                state: Some(note),
                ..Journal::default()
            })
            .unwrap();
        let c = prove(
            &store,
            &config,
            &pins.node_pubkey,
            &prover,
            &offer(),
            snapshot,
            1_800_000_000_000,
        )
        .unwrap();
        assert_eq!(c.budget_gwei, BUDGET);
        let request: ApiRequestV2 = serde_json::from_str(&c.request).unwrap();
        assert_eq!(request.client_request_id, c.nonce_c);
        let vk = std::fs::read(keys.join("request.vk")).unwrap();
        assert!(
            zkapi_browser::verify_request(&request.public_inputs, &request.proof.proof, &vk)
                .unwrap()
        );
        let j = store.load().unwrap();
        assert_eq!(
            j.pending.unwrap().nonce_c,
            c.nonce_c,
            "the pending journal is saved before the credential is returned"
        );
        let secret_hex = secret.to_hex();
        assert!(
            !c.request.contains(secret_hex.trim_start_matches("0x")),
            "the credential carries no secret"
        );
    }

    /// A note holding less than one connection's budget proves nothing, and its journal is left exactly as it was:
    /// no pending connection, the same state, still ready to be closed.
    #[test]
    #[ignore = "needs the proving key: node backend/scripts/fetch-zkapi.mjs"]
    fn a_note_below_one_connections_budget_proves_nothing_and_stays_closable() {
        let pins = crate::zkapi::pins::pins().unwrap();
        let keys =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../backend/native/zkapi");
        let prover = load_prover(
            &std::fs::read(keys.join("request.pk")).unwrap(),
            &pins.deployment.request_proving_key_sha256,
        )
        .unwrap();
        let config = pins.wallet_config().unwrap();
        let args = ConfirmDepositArgs {
            secret: zkapi_browser::generate_deposit_params().secret,
            note_id: 0,
            amount: BUDGET - 1,
            expiry_ts: 1_900_000_000,
        };
        let note = zkapi_browser::confirm_deposit(&config, args).unwrap();
        let leaf = zkapi_browser::note_leaf(&note);
        let mut tree = zkapi_core::merkle::MerkleTree::new();
        tree.set_leaf(0, leaf);
        let snapshot = TreeSnapshot {
            root: tree.root(),
            next_note_id: 1,
            leaves: vec![leaf],
        };
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(&dir.path().join("w.journal"), &[7; 32], "w", "dep").unwrap();
        store
            .save(&Journal {
                state: Some(note),
                ..Journal::default()
            })
            .unwrap();
        let before = store.load().unwrap();
        let err = prove(
            &store,
            &config,
            &pins.node_pubkey,
            &prover,
            &offer(),
            snapshot,
            1_800_000_000_000,
        )
        .unwrap_err();
        assert!(
            err.to_string()
                .contains(&format!("need {BUDGET}, have {}", BUDGET - 1)),
            "{err}"
        );
        assert_eq!(
            serde_json::to_value(store.load().unwrap()).unwrap(),
            serde_json::to_value(&before).unwrap(),
            "nothing was saved"
        );
        assert!(ready(&before).is_ok(), "the note can still be closed");
    }
}
