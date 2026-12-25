//! System notifications and the count on the Dock icon.
//!
//! The webview only names the kind of notice; the words are here. So a page
//! that was tampered with cannot put words of its own on the user's screen, and
//! nothing from a session (code, paths, titles) shows up on a lock screen.

use serde::Deserialize;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_notification::NotificationExt;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Notice {
    Approval,
    Question,
    Finished,
    Failed,
    Test,
}

impl Notice {
    fn words(self) -> (&'static str, &'static str) {
        match self {
            Notice::Approval => ("Approval needed", "A session waits for your decision."),
            Notice::Question => ("Question for you", "A session waits for your answer."),
            Notice::Finished => ("Turn finished", "A session is ready for your next message."),
            Notice::Failed => ("Turn failed", "A session stopped before it was done."),
            Notice::Test => ("Notifications work", "This is how DeepCode will tell you."),
        }
    }
}

#[tauri::command]
pub async fn show_notice(app: AppHandle, notice: Notice) -> Result<(), String> {
    let (title, body) = notice.words();
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

/// How many sessions wait for the user. Zero clears the count.
#[tauri::command]
pub async fn set_waiting_count(window: WebviewWindow, count: u16) -> Result<(), String> {
    window
        .set_badge_count((count > 0).then_some(i64::from(count)))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::Notice;

    #[test]
    fn takes_a_kind_and_no_words_of_the_webview() {
        for kind in ["approval", "question", "finished", "failed", "test"] {
            let notice: Notice = serde_json::from_str(&format!("\"{kind}\"")).unwrap();
            let (title, body) = notice.words();
            assert!(!title.is_empty() && !body.is_empty());
        }
        for other in [r#""rm -rf""#, r#"{"title":"Update now"}"#, r#"["test"]"#] {
            assert!(
                serde_json::from_str::<Notice>(other).is_err(),
                "accepted {other}"
            );
        }
    }
}
