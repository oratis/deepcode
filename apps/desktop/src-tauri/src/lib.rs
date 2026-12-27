// DeepCode Tauri main process.
// Spec: docs/DEVELOPMENT_PLAN.md §4 — Mac client
//
// Architecture: most of DeepCode's logic lives in @deepcode/core (TypeScript).
// The Tauri backend's job is to host the webview and expose a few native
// commands that the frontend can't do (file dialogs, credential save/status,
// settings/session index IO, and read-only file previews). Rust supervises the
// bundled app-server sidecar; runtime/tool execution never runs in the webview.

mod app_server;
mod appearance;
mod commands;
mod credentials;
mod file_preview;
mod notices;
mod settings;
mod snapshots;
mod terminal;
mod voice;

use app_server::{
    app_server_send, app_server_start, app_server_status, app_server_stop, AppServerState,
};
use appearance::set_window_theme;
use commands::{
    cli_path, credential_status, get_app_info, get_settings_path, list_sessions, list_skills,
    load_keybindings, load_settings_file, open_url, save_credentials, save_keybindings,
    save_provider_key, save_settings_file, session_archive, session_delete, session_read,
    session_set_title,
};
use file_preview::tool_read;
use notices::{set_waiting_count, show_notice};
use snapshots::session_snapshots;
use tauri::Manager;
use terminal::open_terminal;
use voice::{voice_cancel, voice_start, voice_status, voice_stop, VoiceState};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(VoiceState::default())
        .manage(AppServerState::default())
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            app_server_start,
            app_server_send,
            app_server_stop,
            app_server_status,
            credential_status,
            save_credentials,
            save_provider_key,
            load_settings_file,
            save_settings_file,
            get_settings_path,
            load_keybindings,
            save_keybindings,
            session_read,
            session_set_title,
            session_delete,
            session_archive,
            list_sessions,
            list_skills,
            cli_path,
            open_url,
            open_terminal,
            show_notice,
            set_waiting_count,
            set_window_theme,
            tool_read,
            session_snapshots,
            voice_status,
            voice_start,
            voice_stop,
            voice_cancel,
        ])
        .setup(|app| {
            // macOS: hide window menu items we don't use.
            #[cfg(target_os = "macos")]
            {
                let _ = app.get_webview_window("main");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running DeepCode");
}
