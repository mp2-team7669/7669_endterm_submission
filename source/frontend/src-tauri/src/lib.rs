mod bindings;
mod commands;
#[cfg(target_os = "android")]
mod embedded_node;
mod error;
mod gift_share;
mod llm;
mod lockdown;
mod notifications;
mod payment_links;
mod payment_request;
mod scheduler;
mod scheme;
mod secrets;
mod signing;
mod storage;
/// The terminal harness's access to `storage` (the `paws-storage` binary).
pub mod storage_cli;
mod wallet;
#[cfg(target_os = "android")]
mod whisper;
mod zkapi;

use tauri::Manager;

/// Hands OS-delivered `paws://` links to the matching Rust handler without broadcasting URLs to the
/// webview: gift links (`paws://gift/…`) carry private keys and stay in Rust (`commands/gift.rs`);
/// payment requests (`paws://pay/…`) go to `commands/payment_requests.rs`.
fn handle_os_links(app: &tauri::AppHandle, args: &[String]) {
    for url in commands::gift::deep_link_urls(args) {
        commands::gift::accept_link(app, url);
    }
    commands::payment_requests::receive(app, args.iter().cloned());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = bindings::builder();

    // Writes the TypeScript bindings on every debug run
    #[cfg(debug_assertions)]
    if let Err(e) = bindings::export(&builder) {
        eprintln!("[bindings] {e}");
    }

    let context = tauri::generate_context!();
    let dev_url = context.config().build.dev_url.clone();

    let tauri_builder = tauri::Builder::default();
    // Before every other plugin (its docs require it): a second launch (Windows/Linux, a paws://
    // link opened while PAWS runs) hands its arguments here, in Rust, and exits. Links stay in
    // Rust and are never broadcast to the page (handle_os_links). Desktop only: a phone has one
    // instance and no window to unminimize.
    #[cfg(desktop)]
    let tauri_builder =
        tauri_builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            handle_os_links(app, &argv);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    tauri_builder
        // The navigation allowlist covers every webview, the config-built window included: windows
        // are built after every plugin is set up, whatever the order.
        .plugin(lockdown::plugin(dev_url))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        // Native notifications through one cross-platform API (Windows, macOS, Linux).
        .plugin(tauri_plugin_notification::init())
        // A PDF dragged onto the window reaches Rust from the OS, never through the webview (commands/documents.rs).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drop) = event {
                commands::documents::on_drag_drop(window.app_handle(), drop);
            }
        })
        .setup(|app| {
            // WebView2's own browser functions off (Windows only; see lockdown.rs).
            if let Some(window) = app.get_webview_window("main") {
                lockdown::apply(&window);
            }
            app.manage(storage::Storage::new(
                app.path().app_data_dir()?.join("profiles"),
            ));
            // Lets the Node backend's pushed events (live prices) reach the window
            app.state::<commands::backend::Backend>()
                .set_app(app.handle().clone());
            // The notification worker first, so the bridge and the scheduler can hand it events.
            notifications::start(app.handle().clone());
            if let Some(sink) = app
                .state::<notifications::NotificationManager>()
                .node_sink()
            {
                app.state::<commands::backend::Backend>()
                    .set_event_sink(sink);
            }
            // Runs only while the app is open; acts only while local data is unlocked.
            scheduler::start(app.handle().clone());
            app.manage(commands::gift::GiftShare(std::sync::Arc::new(
                gift_share::SystemShare::new(app.handle().clone()),
            )));
            // Registers the `paws://` URI scheme on Windows dev & Linux without emitting URLs to JS.
            if let Err(e) = scheme::register(app.handle()) {
                eprintln!("[scheme] {e}");
            }
            // Started by a paws:// link (Windows/Linux pass it as an argument).
            let args: Vec<String> = std::env::args().collect();
            handle_os_links(app.handle(), &args);
            Ok(())
        })
        .manage(commands::payment_requests::IncomingLinks::default())
        .manage(commands::backend::Backend::default())
        .manage(commands::gift::Claims::default())
        .manage(commands::downloads::Downloads::default())
        .manage(commands::documents::Documents::default())
        .manage(scheduler::Scheduler::default())
        .manage(notifications::NotificationManager::default())
        .manage(notifications::monitor::Monitor::default())
        .invoke_handler(builder.invoke_handler())
        .build(context)
        .unwrap_or_else(|e| {
            eprintln!("PAWS could not start: {e}");
            std::process::exit(1);
        })
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                close_ai_connection(app, api);
            }
            // macOS hands opened paws:// links to the running app as an event, here in Rust.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                let urls: Vec<String> = urls.iter().map(|u| u.to_string()).collect();
                handle_os_links(app, &urls);
            }
        });
}

/// The app is quitting (its last window closed): the paid AI connection ends first and its records are saved, as at
/// lock (commands/zkapi.rs end_connection, at most its 10 s timeout; the window is already gone): a connection the node
/// closed is settled at once, where one left open waits on serverd's sweep and its charge can't be checked. A second
/// quit meanwhile exits at once; a kill or a crash still leaves the connection open.
fn close_ai_connection(app: &tauri::AppHandle, api: &tauri::ExitRequestApi) {
    static CLOSING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !app.state::<commands::backend::Backend>().running()
        || CLOSING.swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }
    api.prevent_exit();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        commands::zkapi::end_connection(
            &app.state::<commands::backend::Backend>(),
            &app.state::<storage::Storage>(),
        )
        .await;
        app.exit(0);
    });
}
