//! Stub of the `tauri` crate for the audit build (see ../../make-core.mjs).
//! * `command`: a no-op attribute (the real one only generates the IPC wrapper).
//! * `State`: the managed-state handle in a command's arguments. The real one has no public
//!   constructor; here `State::from(&value)` lets the harness pass the value the app would manage.
//! * `async_runtime`: Tauri's own is a global tokio multi-thread runtime; so is this one.
pub use tauri_macros_stub::command;

pub struct State<'r, T: Send + Sync + 'static>(&'r T);
impl<'r, T: Send + Sync + 'static> From<&'r T> for State<'r, T> {
    fn from(v: &'r T) -> Self {
        State(v)
    }
}
impl<T: Send + Sync + 'static> std::ops::Deref for State<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        self.0
    }
}
impl<'r, T: Send + Sync + 'static> State<'r, T> {
    pub fn inner(&self) -> &'r T {
        self.0
    }
}

pub mod async_runtime {
    use std::sync::OnceLock;
    pub use tokio::task::{JoinHandle, spawn_blocking};
    fn rt() -> &'static tokio::runtime::Runtime {
        static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
        RT.get_or_init(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime"))
    }
    pub fn block_on<F: std::future::Future>(f: F) -> F::Output {
        rt().block_on(f)
    }
}
