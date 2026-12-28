// Read/write ~/.deepcode/credentials.json with chmod 600.
// The CLI and the app-server read the same file (packages/core/src/credentials),
// so the names in it are theirs: apiKey, authToken, baseURL, providers.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::Write;
use std::path::{Path, PathBuf};

/// A provider whose key is stored on its own, as `validProviderId` in the core
/// has it. DeepSeek's key is the top-level one.
fn is_other_provider(id: &str) -> bool {
    id != "deepseek"
        && (1..=32).contains(&id.len())
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The DeepSeek connection, as the renderer sends it.
#[derive(Default, Deserialize)]
pub struct Credentials {
    pub api_key: Option<String>,
    pub auth_token: Option<String>,
    pub base_url: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    pub has_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// Ids of the other providers that have a stored key.
    pub providers: Vec<String>,
}

/// The file as it is, so that a change to one entry leaves the others alone.
type File = Map<String, Value>;

pub fn credentials_path() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    Some(home.join(".deepcode").join("credentials.json"))
}

fn required_path() -> Result<PathBuf, String> {
    credentials_path().ok_or_else(|| "no home directory".into())
}

fn read_from(path: &Path) -> Result<File, String> {
    match std::fs::read_to_string(path) {
        // The error must not quote the file: it holds keys.
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("{} is not valid (line {})", path.display(), e.line())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(File::new()),
        Err(e) => Err(format!("read {}: {}", path.display(), e)),
    }
}

fn text<'a>(file: &'a File, name: &str) -> Option<&'a str> {
    let value = file.get(name)?.as_str()?;
    (!value.trim().is_empty()).then_some(value)
}

fn status_of(file: &File, in_keychain: impl FnOnce() -> bool) -> CredentialStatus {
    // The second name of each is what versions up to 0.6.1 wrote.
    let names = ["apiKey", "authToken", "api_key", "auth_token"];
    let providers = file.get("providers").and_then(Value::as_object);
    CredentialStatus {
        has_key: names.iter().any(|name| text(file, name).is_some()) || in_keychain(),
        base_url: text(file, "baseURL")
            .or(text(file, "base_url"))
            .map(str::to_string),
        providers: providers
            .into_iter()
            .flatten()
            .filter(|(id, entry)| {
                let entry = entry.as_object();
                is_other_provider(id) && entry.is_some_and(|e| text(e, "apiKey").is_some())
            })
            .map(|(id, _)| id.clone())
            .collect(),
    }
}

pub fn status() -> Result<CredentialStatus, String> {
    let file = credentials_path().map_or_else(|| Ok(File::new()), |p| read_from(&p))?;
    Ok(status_of(&file, keychain_has_key))
}

/// Whether the CLI stored a key in the Keychain. Asks for the entry, not for
/// the secret in it, so macOS shows no prompt and nothing is read.
#[cfg(target_os = "macos")]
fn keychain_has_key() -> bool {
    ["deepseek-api-key", "deepseek-auth-token"]
        .iter()
        .any(|account| {
            std::process::Command::new("/usr/bin/security")
                .args(["find-generic-password", "-s", "deepcode", "-a", account])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
}

#[cfg(not(target_os = "macos"))]
fn keychain_has_key() -> bool {
    false
}

fn checked_key(key: &str) -> Result<String, String> {
    let key = key.trim();
    if key.is_empty() || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("The key is empty or contains spaces or line breaks".into());
    }
    Ok(key.to_string())
}

/// Replace the DeepSeek connection and keep the keys of the other providers.
pub fn write(creds: &Credentials) -> Result<(), String> {
    write_to(&required_path()?, creds)
}

fn write_to(path: &Path, creds: &Credentials) -> Result<(), String> {
    let clean = |value: &Option<String>| value.as_deref().map(checked_key).transpose();
    let connection = [
        ("apiKey", "api_key", clean(&creds.api_key)?),
        ("authToken", "auth_token", clean(&creds.auth_token)?),
        ("baseURL", "base_url", creds.base_url.clone()),
    ];
    // Without a key this only changes the address, and the stored key stays.
    let new_key = connection[..2].iter().any(|(_, _, key)| key.is_some());
    let mut file = read_from(path)?;
    for (name, old_name, value) in connection {
        if !new_key && name != "baseURL" {
            continue;
        }
        file.remove(old_name);
        match value {
            Some(value) => file.insert(name.into(), value.into()),
            None => file.remove(name),
        };
    }
    store(path, &file)
}

/// Store the key of a provider other than DeepSeek, or remove it.
pub fn write_provider_key(provider: &str, key: Option<&str>) -> Result<(), String> {
    write_provider_key_to(&required_path()?, provider, key)
}

fn write_provider_key_to(path: &Path, provider: &str, key: Option<&str>) -> Result<(), String> {
    if !is_other_provider(provider) {
        return Err(format!("Unknown provider: {provider}"));
    }
    let key = key.map(checked_key).transpose()?;
    let mut file = read_from(path)?;
    let providers = file
        .entry("providers")
        .or_insert_with(|| File::new().into())
        .as_object_mut()
        .ok_or_else(|| format!("{} is not valid (providers)", path.display()))?;
    match key {
        Some(key) => providers.insert(provider.into(), serde_json::json!({ "apiKey": key })),
        None => providers.remove(provider),
    };
    store(path, &file)
}

/// Write a file that only the user can read from its first byte on, then move
/// it into place, so nobody ever sees a readable or half-written one.
fn store(path: &Path, file: &File) -> Result<(), String> {
    let dir = path.parent().ok_or("no parent directory")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {}", dir.display(), e))?;
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(".credentials.{}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(raw.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, path));
    written.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("write {}: {}", path.display(), e)
    })
}

// ── Contract ───────────────────────────────────────────────────────────
// Keys stay in the backend. The renderer sends them and only ever gets a
// CredentialStatus back.
#[cfg(test)]
mod contract_tests {
    use super::*;

    struct TempFile(PathBuf);
    impl TempFile {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("dc-creds-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir.join("credentials.json"))
        }
        fn json(&self) -> serde_json::Value {
            serde_json::from_str(&std::fs::read_to_string(&self.0).unwrap()).unwrap()
        }
    }
    impl Drop for TempFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    fn from_renderer() -> Credentials {
        // What `saveCredentials` in tauri-api.ts sends.
        serde_json::from_value(serde_json::json!({
            "api_key": " sk ", "auth_token": "tok", "base_url": "https://h/v1"
        }))
        .unwrap()
    }

    #[test]
    fn writes_the_names_the_app_server_reads() {
        let file = TempFile::new("names");
        write_to(&file.0, &from_renderer()).unwrap();
        assert_eq!(
            file.json(),
            serde_json::json!({ "apiKey": "sk", "authToken": "tok", "baseURL": "https://h/v1" })
        );
    }

    #[test]
    fn replaces_only_what_it_was_given() {
        let file = TempFile::new("replace");
        std::fs::create_dir_all(file.0.parent().unwrap()).unwrap();
        // The old names, as versions up to 0.6.1 wrote them, and one from the future.
        std::fs::write(
            &file.0,
            r#"{"api_key":"old","base_url":"https://o","later":[1]}"#,
        )
        .unwrap();
        let status = status_of(&read_from(&file.0).unwrap(), || false);
        assert!(status.has_key);
        assert_eq!(status.base_url.as_deref(), Some("https://o"));
        // Renaming the old key here could make it win over a newer one in the Keychain.
        write_provider_key_to(&file.0, "kimi", Some("moon")).unwrap();
        assert_eq!(
            file.json(),
            serde_json::json!({ "api_key": "old", "base_url": "https://o", "later": [1],
                "providers": { "kimi": { "apiKey": "moon" } } })
        );
        let address = Credentials {
            base_url: Some("https://n".into()),
            ..Default::default()
        };
        write_to(&file.0, &address).unwrap();
        assert_eq!(file.json()["api_key"], "old");
        assert_eq!(file.json()["baseURL"], "https://n");
        let connection = Credentials {
            api_key: Some("new".into()),
            ..Default::default()
        };
        write_to(&file.0, &connection).unwrap();
        assert_eq!(
            file.json(),
            serde_json::json!({ "apiKey": "new", "later": [1],
                "providers": { "kimi": { "apiKey": "moon" } } })
        );
    }

    #[test]
    fn keeps_each_key_when_another_one_changes() {
        let file = TempFile::new("separate");
        write_provider_key_to(&file.0, "kimi", Some("moon")).unwrap();
        write_provider_key_to(&file.0, "glm", Some("zhipu")).unwrap();
        write_to(&file.0, &from_renderer()).unwrap();
        write_provider_key_to(&file.0, "glm", None).unwrap();
        let stored = read_from(&file.0).unwrap();
        assert_eq!(text(&stored, "apiKey"), Some("sk"));
        assert_eq!(status_of(&stored, || false).providers, ["kimi"]);
    }

    #[test]
    fn refuses_unknown_providers_and_broken_keys() {
        let file = TempFile::new("refuse");
        let long = "a".repeat(33);
        for provider in [
            "deepseek",
            "",
            "__proto__",
            "My lab",
            "-a",
            "1a",
            "a.b",
            &long,
        ] {
            assert!(write_provider_key_to(&file.0, provider, Some("k")).is_err());
        }
        for key in ["", "  ", "a b", "a\nb", "a\u{0}b"] {
            assert!(write_provider_key_to(&file.0, "kimi", Some(key)).is_err());
        }
        assert!(!file.0.exists());
    }

    #[test]
    fn does_not_replace_or_quote_a_file_it_cannot_read() {
        let file = TempFile::new("broken");
        std::fs::create_dir_all(file.0.parent().unwrap()).unwrap();
        let broken = r#"{"apiKey": "sk-hidden", "providers": {"kimi""#;
        std::fs::write(&file.0, broken).unwrap();
        let error = write_to(&file.0, &from_renderer()).unwrap_err();
        assert!(!error.contains("sk-hidden"), "{error}");
        assert_eq!(std::fs::read_to_string(&file.0).unwrap(), broken);
    }

    #[cfg(unix)]
    #[test]
    fn only_the_user_can_read_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let file = TempFile::new("mode");
        std::fs::create_dir_all(file.0.parent().unwrap()).unwrap();
        std::fs::write(&file.0, "{}").unwrap();
        std::fs::set_permissions(&file.0, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_to(&file.0, &from_renderer()).unwrap();
        assert_eq!(
            std::fs::metadata(&file.0).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::read_dir(file.0.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[test]
    fn status_says_which_keys_exist_and_never_what_they_are() {
        let file = TempFile::new("status");
        write_to(&file.0, &from_renderer()).unwrap();
        write_provider_key_to(&file.0, "glm", Some("zhipu-secret")).unwrap();
        let status = status_of(&read_from(&file.0).unwrap(), || false);
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({ "hasKey": true, "baseUrl": "https://h/v1", "providers": ["glm"] })
        );
    }

    #[test]
    fn keeps_the_key_of_a_provider_of_the_user() {
        let file = TempFile::new("own");
        write_provider_key_to(&file.0, "our-lab2", Some("k")).unwrap();
        let mut stored = read_from(&file.0).unwrap();
        assert_eq!(status_of(&stored, || false).providers, ["our-lab2"]);
        // Written by hand, and of no use to anybody.
        stored["providers"]["Not a name"] = serde_json::json!({ "apiKey": "k" });
        stored["providers"]["empty"] = serde_json::json!({ "apiKey": " " });
        assert_eq!(status_of(&stored, || false).providers, ["our-lab2"]);
    }

    #[test]
    fn counts_a_key_that_the_cli_put_in_the_keychain() {
        assert!(status_of(&File::new(), || true).has_key);
        assert!(!status_of(&File::new(), || false).has_key);
    }
}
