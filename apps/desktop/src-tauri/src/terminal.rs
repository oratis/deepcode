// A window of the user's own terminal in the folder of a session. What they run
// there is theirs: no permissions of the agent apply, and it sees none of it.
// Decision: docs/adr/0025-terminal-and-preview.md

use std::path::Path;

/// Terminal opens a folder as a place to be in, but runs a file. The renderer
/// must not be able to run anything, so it has to be a folder.
fn checked(folder: &str) -> Result<&Path, String> {
    let path = Path::new(folder);
    if !path.is_absolute() || folder.contains('\0') {
        return Err("Not a folder.".to_string());
    }
    if !path.is_dir() {
        return Err(format!("There is no folder {folder}."));
    }
    Ok(path)
}

#[tauri::command]
pub async fn open_terminal(folder: String) -> Result<(), String> {
    let path = checked(&folder)?;
    if !cfg!(target_os = "macos") {
        return Err("Only on macOS.".to_string());
    }
    let done = tokio::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(path)
        .output()
        .await
        .map_err(|error| error.to_string())?;
    if done.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&done.stderr).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_folder_is_opened() {
        let root = std::env::temp_dir().join(format!("deepcode-terminal-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let script = root.join("run.command");
        std::fs::write(&script, "echo no").unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&script, &link).unwrap();

        assert!(checked(root.to_str().unwrap()).is_ok());
        for refused in [
            script.to_str().unwrap(),
            link.to_str().unwrap(),
            root.join("nothing").to_str().unwrap(),
            "",
            ".",
            "-a",
            "/tmp\0/x",
            "https://example.com",
        ] {
            assert!(checked(refused).is_err(), "{refused}");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}
