//! The app's encrypted local storage for the terminal harness (`pnpm harness`). See src/storage_cli.rs.
//!
//! Usage: paws-storage <profiles directory>
//! The harness passes the app's own directory (<app data>/com.paws.frontend/profiles).

fn main() {
    let Some(root) = std::env::args_os().nth(1) else {
        eprintln!("usage: paws-storage <profiles directory>");
        std::process::exit(2);
    };
    frontend_lib::storage_cli::run(std::path::PathBuf::from(root));
}
