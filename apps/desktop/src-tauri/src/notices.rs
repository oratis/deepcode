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

/// The language the interface is shown in.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Language {
    En,
    Zh,
}

impl Notice {
    fn words(self, language: Language) -> (&'static str, &'static str) {
        use Language::{En, Zh};
        match (self, language) {
            (Notice::Approval, En) => ("Approval needed", "A session waits for your decision."),
            (Notice::Approval, Zh) => ("需要批准", "有会话在等你决定。"),
            (Notice::Question, En) => ("Question for you", "A session waits for your answer."),
            (Notice::Question, Zh) => ("有问题要问你", "有会话在等你回答。"),
            (Notice::Finished, En) => {
                ("Turn finished", "A session is ready for your next message.")
            }
            (Notice::Finished, Zh) => ("这一轮已完成", "会话可以接收下一条消息了。"),
            (Notice::Failed, En) => ("Turn failed", "A session stopped before it was done."),
            (Notice::Failed, Zh) => ("这一轮失败了", "有会话没做完就停了。"),
            (Notice::Test, En) => ("Notifications work", "This is how DeepCode will tell you."),
            (Notice::Test, Zh) => ("通知可以用", "DeepCode 会这样通知你。"),
        }
    }
}

#[tauri::command]
pub async fn show_notice(app: AppHandle, notice: Notice, language: Language) -> Result<(), String> {
    let (title, body) = notice.words(language);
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
    use super::{Language, Notice};

    #[test]
    fn takes_a_kind_and_no_words_of_the_webview() {
        for kind in ["approval", "question", "finished", "failed", "test"] {
            let notice: Notice = serde_json::from_str(&format!("\"{kind}\"")).unwrap();
            let [en, zh] = ["en", "zh"].map(|language| {
                let language: Language = serde_json::from_str(&format!("\"{language}\"")).unwrap();
                notice.words(language)
            });
            assert!(en.0.is_ascii() && en.1.is_ascii() && !en.0.is_empty() && !en.1.is_empty());
            assert!(!zh.0.is_ascii() && !zh.1.is_ascii());
        }
        for other in [r#""rm -rf""#, r#"{"title":"Update now"}"#, r#"["test"]"#] {
            assert!(
                serde_json::from_str::<Notice>(other).is_err(),
                "accepted {other}"
            );
            assert!(
                serde_json::from_str::<Language>(other).is_err(),
                "accepted {other}"
            );
        }
    }
}
