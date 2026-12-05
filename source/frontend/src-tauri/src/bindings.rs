use specta_typescript::Typescript;
use tauri_specta::{Builder, collect_commands};

use crate::commands;

/// Where the generated TypeScript lands, relative to `src-tauri/`.
pub const BINDINGS_PATH: &str = "../../backend/src/platform/bindings.ts";

/// Every command the webview can call. Add new commands here.
pub fn builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new().commands(collect_commands![
        commands::wallet::list_wallets,
        commands::wallet::get_accounts,
        commands::wallet::delete_wallet,
        commands::storage::storage_status,
        commands::storage::create_storage_profile,
        commands::storage::unlock_storage,
        commands::storage::lock_storage,
        commands::storage::erase_local_data,
        commands::storage::change_storage_password,
        commands::storage::storage_get,
        commands::storage::storage_set,
        commands::storage::preferences_get,
        commands::storage::preferences_set,
        commands::storage::preferences_clear,
        commands::backend::backend_call,
        commands::signing::review_send,
        commands::signing::review_swap_step,
        commands::signing::wallet_policy_get,
        commands::signing::wallet_policy_set,
        commands::batch::review_batch,
        commands::ledger::ledger_export,
        commands::transactions::track_transaction,
        commands::transactions::update_tracked_transaction,
        commands::transactions::list_tracked_transactions,
        commands::transactions::list_incoming_transfers,
        commands::transactions::monitored_account_since,
        commands::price_alerts::price_alert_create,
        commands::price_alerts::price_alert_list,
        commands::price_alerts::price_alert_update,
        commands::price_alerts::price_alert_delete,
        commands::reminders::reminder_create,
        commands::buckets::buckets_list,
        commands::buckets::bucket_create,
        commands::buckets::bucket_rename,
        commands::buckets::bucket_archive,
        commands::buckets::transaction_bucket_assign,
        commands::buckets::transaction_bucket_reassign,
        commands::buckets::transaction_bucket_remove,
        commands::buckets::transaction_bucket_get,
        commands::buckets::bucket_transactions_list,
        commands::buckets::bucket_transactions_count,
        commands::buckets::bucket_spending_summary,
        commands::buckets::bucket_spending_by_category,
        commands::buckets::bucket_spending_distribution,
        commands::contacts::list_contacts,
        commands::contacts::add_contact,
        commands::contacts::update_contact,
        commands::contacts::delete_contact,
        commands::contacts::contact_origin_mark,
        commands::contacts::contact_origin_list,
        commands::contacts::contact_counterparties,
        commands::contacts::contact_origin_confirm,
        commands::session_memory::session_start,
        commands::session_memory::session_touch,
        commands::session_memory::session_end,
        commands::session_memory::session_add_mentions,
        commands::session_memory::session_add_turn,
        commands::session_memory::session_recent,
        commands::gift::gift_claim,
        commands::gift::gift_claim_from_clipboard,
        commands::gift::gift_claim_link,
        commands::gift::gift_claim_view,
        commands::gift::gift_next_address,
        commands::gift::gift_open_claims,
        commands::gift::gift_recover,
        commands::gift::gift_share,
        commands::gift::gift_share_again,
        commands::gift::gift_take_back,
        commands::gift::gift_unlock_claim,
        commands::gift::gifts_list,
        commands::gift::claimed_gifts_list,
        commands::safety_preferences::safety_prefs_get,
        commands::safety_preferences::safety_prefs_set,
        commands::safety_preferences::safety_only_contacts_off,
        commands::payment_requests::payment_request_verify,
        commands::payment_requests::payment_request_take_incoming,
        commands::payment_requests::payment_links_pending,
        commands::payment_requests::payment_link_settle,
        commands::payment_requests::payment_request_open,
        commands::payment_requests::payment_request_create,
        commands::payment_requests::payment_requests_list,
        commands::payment_requests::payment_request_status,
        commands::payment_requests::payment_request_cancel,
        commands::payment_requests::payment_replay_advance,
        commands::schedules::review_schedule,
        commands::schedules::create_schedule,
        commands::schedules::list_schedules,
        commands::schedules::get_schedule,
        commands::schedules::pause_schedule,
        commands::schedules::resume_schedule,
        commands::schedules::cancel_schedule,
        commands::schedules::revoke_schedule_authorization,
        commands::schedules::list_occurrences,
        commands::schedules::approve_missed_occurrence,
        commands::schedules::dismiss_missed_occurrence,
        commands::schedules::scheduler_status,
        commands::pool::tauri::pool_state,
        commands::pool::tauri::pool_withdrawal_state,
        commands::pool::tauri::pool_registration_status,
        commands::pool::tauri::pool_prepare_registration,
        commands::pool::tauri::pool_approve_registration,
        commands::pool::tauri::pool_submit_registration,
        commands::pool::tauri::pool_prepare_deposit,
        commands::pool::tauri::pool_approve_deposit,
        commands::pool::tauri::pool_submit_deposit,
        commands::pool::tauri::pool_scan,
        commands::pool::tauri::pool_note_status,
        commands::pool::tauri::pool_prepare_direct_withdraw,
        commands::pool::tauri::pool_approve_direct_withdraw,
        commands::pool::tauri::pool_submit_direct_withdraw,
        commands::pool::tauri::pool_prepare_ragequit,
        commands::pool::tauri::pool_approve_ragequit,
        commands::pool::tauri::pool_submit_ragequit,
        commands::pool::tauri::pool_reconcile,
        commands::pool::tauri::pool_discard,
        commands::pool::tauri::pool_pending,
        commands::pool::tauri::pool_submit,
        commands::pool::tauri::pool_notes,
        commands::pool::tauri::pool_unlock,
        commands::pool::tauri::pool_prepare_funding,
        commands::pool::tauri::pool_approve_funding,
        commands::pool::tauri::pool_session,
        commands::pool::tauri::pool_lock,
        commands::notifications::list_notifications,
        commands::notifications::get_notification,
        commands::notifications::get_unread_count,
        commands::notifications::mark_notification_read,
        commands::notifications::mark_all_notifications_read,
        commands::notifications::dismiss_notification,
        commands::notifications::get_notification_preferences,
        commands::notifications::update_notification_preferences,
        commands::notifications::get_notification_delivery_status,
        commands::notifications::request_notification_permission,
        commands::notifications::get_followed_tokens,
        commands::notifications::follow_token,
        commands::notifications::unfollow_token,
        commands::notifications::list_unlisted_tokens,
        commands::notifications::dismiss_unlisted_token,
        commands::downloads::save_download,
        commands::downloads::open_download,
        commands::downloads::show_download,
        commands::documents::document_pick,
        commands::documents::document_take_drop,
        commands::documents::documents_take,
        commands::documents::documents_dismiss,
    ])
}

pub fn export(builder: &Builder<tauri::Wry>) -> Result<(), String> {
    builder
        .export(Typescript::default(), BINDINGS_PATH)
        .map_err(|e| format!("failed to export TypeScript bindings: {e}"))?;
    tidy_file(BINDINGS_PATH).map_err(|e| format!("failed to tidy TypeScript bindings: {e}"))
}

/// specta-typescript 0.0.15 joins a string union's variants with `" | "` and writes a documented
/// variant's doc comment on its own line before it, so `enum E { A, /// doc ⏎ B }` comes out as
/// `"a" | ⏎ /** doc */ ⏎ "b"` with a trailing space after the `|`. Removing trailing whitespace
/// keeps the generated file clean (`git diff --check`) without changing any type or comment.
fn tidy(text: &str) -> String {
    let mut out = text
        .lines()
        .map(str::trim_end)
        .collect::<Vec<_>>()
        .join("\n");
    if text.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn tidy_file(path: &str) -> std::io::Result<()> {
    let text = std::fs::read_to_string(path)?;
    let tidied = tidy(&text);
    if tidied != text {
        std::fs::write(path, tidied)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    /// `cargo test` regenerates bindings.ts without launching the app.
    #[test]
    fn export_bindings() {
        assert_eq!(super::export(&super::builder()), Ok(()));
        let text = std::fs::read_to_string(super::BINDINGS_PATH).unwrap_or_default();
        assert!(!text.is_empty(), "bindings were written");
        assert!(
            text.lines().all(|l| l == l.trim_end()),
            "generated bindings must not have trailing whitespace"
        );
        // Spec docs/tasks/document-attachments.md §2.2.2: the document commands take no path, bytes, base64 or
        // JSON. These signatures are generated from the Rust parameters, so a new parameter fails here.
        for signature in [
            "documentPick: (sessionId: string, options?: InvokeOptions)",
            "documentsTake: (handle: string, sessionId: string, options?: InvokeOptions)",
            "documentsDismiss: (handle: string, options?: InvokeOptions)",
        ] {
            assert!(
                text.contains(signature),
                "document command signature changed: {signature}"
            );
        }
    }

    #[test]
    fn tidy_removes_only_trailing_whitespace() {
        let generated = "export type P = \"granted\" | \"denied\" | \n/** Not decided yet. */\n\"prompt\" | \n\"unavailable\";\n\tindented: x;  \n";
        assert_eq!(
            super::tidy(generated),
            "export type P = \"granted\" | \"denied\" |\n/** Not decided yet. */\n\"prompt\" |\n\"unavailable\";\n\tindented: x;\n"
        );
        assert_eq!(super::tidy("no newline at end  "), "no newline at end");
        assert_eq!(super::tidy("already clean\n"), "already clean\n");
    }
}
