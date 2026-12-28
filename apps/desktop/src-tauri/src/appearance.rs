//! The theme of the native window: title bar, menus and dialogs.

use serde::Deserialize;
use tauri::{window::Color, Theme, WebviewWindow};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    System,
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Shown {
    Light,
    Dark,
}

impl Shown {
    /// The transparent title bar shows this color: `--bg-1` in index.css.
    fn background(self) -> Color {
        match self {
            Shown::Light => Color(0xff, 0xff, 0xff, 0xff),
            Shown::Dark => Color(0x11, 0x14, 0x1b, 0xff),
        }
    }
}

#[tauri::command]
pub async fn set_window_theme(
    window: WebviewWindow,
    theme: Choice,
    shown: Shown,
) -> Result<(), String> {
    window
        .set_theme(match theme {
            Choice::System => None,
            Choice::Light => Some(Theme::Light),
            Choice::Dark => Some(Theme::Dark),
        })
        .and_then(|()| window.set_background_color(Some(shown.background())))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::Shown;

    #[test]
    fn the_title_bar_has_the_color_of_the_page_below_it() {
        let css = include_str!("../../src/index.css");
        let (dark, light) = css.split_once(":root[data-theme='light']").unwrap();
        for (styles, shown) in [(dark, Shown::Dark), (light, Shown::Light)] {
            let color = shown.background();
            let line = format!("--bg-1: #{:02x}{:02x}{:02x};", color.0, color.1, color.2);
            assert!(styles.contains(&line), "{shown:?} is not {line}");
        }
    }
}
