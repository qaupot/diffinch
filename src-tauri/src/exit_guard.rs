use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct ExitGuard {
    enabled: AtomicBool,
    confirmed: AtomicBool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ExitRequest {
    Enable,
    Confirm,
}

impl ExitGuard {
    pub fn intercept(&self) -> bool {
        self.enabled.load(Ordering::SeqCst) && !self.confirmed.load(Ordering::SeqCst)
    }

    fn apply(&self, request: &ExitRequest) {
        match request {
            ExitRequest::Enable => self.enabled.store(true, Ordering::SeqCst),
            ExitRequest::Confirm => self.confirmed.store(true, Ordering::SeqCst),
        }
    }
}

#[tauri::command]
pub fn app_exit(app: AppHandle, guard: State<'_, ExitGuard>, request: ExitRequest) {
    guard.apply(&request);
    if matches!(request, ExitRequest::Confirm) {
        app.exit(0);
    }
}

pub fn request_exit(app: &AppHandle) -> bool {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
        return window.emit("request-exit", ()).is_ok();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_intercepts_after_the_frontend_is_ready_and_until_exit_is_confirmed() {
        let guard = ExitGuard::default();
        assert!(!guard.intercept());
        guard.apply(&ExitRequest::Enable);
        assert!(guard.intercept());
        // Cancelled/repeated close requests leave the guard armed.
        assert!(guard.intercept());
        guard.apply(&ExitRequest::Confirm);
        assert!(!guard.intercept());
        // A late registration cannot block the already-confirmed exit.
        guard.apply(&ExitRequest::Enable);
        assert!(!guard.intercept());
    }
}
