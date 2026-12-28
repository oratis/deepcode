// Tauri command handlers — these are invoked from the renderer via
// `import { invoke } from '@tauri-apps/api/core'; await invoke('cmd_name', args)`.

use crate::credentials::{self, Credentials};
use crate::settings;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Serialize)]
pub struct AppInfo {
    pub version: String,
    pub platform: String,
    pub home_dir: Option<PathBuf>,
}

#[tauri::command]
pub fn get_app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        home_dir: dirs::home_dir(),
    }
}

#[tauri::command]
pub fn credential_status() -> Result<credentials::CredentialStatus, String> {
    credentials::status()
}

#[tauri::command]
pub fn save_credentials(creds: Credentials) -> Result<(), String> {
    credentials::write(&creds)
}

/// Store the key of a provider other than DeepSeek; no key removes it.
#[tauri::command]
pub fn save_provider_key(provider: String, api_key: Option<String>) -> Result<(), String> {
    credentials::write_provider_key(&provider, api_key.as_deref())
}

#[tauri::command]
pub fn load_settings_file() -> Result<serde_json::Value, String> {
    settings::read_user()
}

#[tauri::command]
pub fn save_settings_file(value: serde_json::Value) -> Result<(), String> {
    settings::write_user(&value)
}

#[tauri::command]
pub fn get_settings_path() -> Option<PathBuf> {
    settings::user_settings_path()
}

/// Read ~/.deepcode/keybindings.json — returns {} if absent.
#[tauri::command]
pub fn load_keybindings() -> Result<serde_json::Value, String> {
    let Some(home) = dirs::home_dir() else {
        return Ok(serde_json::json!({}));
    };
    let path = home.join(".deepcode").join("keybindings.json");
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(e) => Err(format!("read {}: {}", path.display(), e)),
    }
}

/// Read a session's JSONL and return its message lines (skipping the
/// `session_meta` header and any unparseable lines). Each returned value is the
/// canonical `{ type, role, content, timestamp }` object. Returns an empty vec
/// if the file doesn't exist.
#[tauri::command]
pub fn session_read(id: String) -> Result<Vec<serde_json::Value>, String> {
    safe_session_id(&id)?;
    let Some(home) = dirs::home_dir() else {
        return Err("no home directory".into());
    };
    let dir = home.join(".deepcode").join("sessions");
    let path = readable_session_path(&dir, &id);
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("read {}: {}", path.display(), e)),
    };
    parse_session_messages(&text)
}

fn readable_session_path(dir: &std::path::Path, id: &str) -> PathBuf {
    let canonical = dir.join(format!("{id}.v1.jsonl"));
    if canonical.exists() {
        canonical
    } else {
        dir.join(format!("{id}.jsonl"))
    }
}

fn parse_session_messages(text: &str) -> Result<Vec<serde_json::Value>, String> {
    let lines: Vec<&str> = text.split('\n').collect();
    let last_content = lines.iter().rposition(|line| !line.trim().is_empty());
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v = match serde_json::from_str::<serde_json::Value>(line) {
            Ok(value) => value,
            Err(_) if Some(index) == last_content && !text.ends_with('\n') => {
                continue; // recover an interrupted final append only
            }
            Err(error) => {
                return Err(format!("corrupt session at line {}: {}", index + 1, error));
            }
        };
        // Desktop sessions tag messages with type:"message"; CLI/headless sessions
        // write bare {role, content} lines with no type. Accept both, skip meta.
        let t = v.get("type").and_then(|t| t.as_str());
        let is_role_msg = matches!(
            v.get("role").and_then(|r| r.as_str()),
            Some("user") | Some("assistant")
        );
        if t == Some("message") || (t.is_none() && is_role_msg) {
            if !v.get("content").is_some_and(|content| content.is_array()) {
                return Err(format!(
                    "corrupt session at line {}: message content must be an array",
                    index + 1
                ));
            }
            out.push(v);
        }
    }
    Ok(out)
}

/// List session files under ~/.deepcode/sessions/. Returns just metadata.
#[derive(Serialize)]
pub struct SessionMeta {
    pub id: String,
    pub path: PathBuf,
    pub size_bytes: u64,
    pub updated_at_secs: u64,
    /// Human-readable title derived from the first user message (falls back to
    /// the id when the session has no user message yet). Single word → no
    /// rename_all needed; the renderer reads `title`.
    pub title: String,
}

/// A session's display title. Prefers a manual title set on the `session_meta`
/// header line (from a rename); otherwise derives one from the first
/// user message (first non-empty line, truncated). Returns None if neither.
fn derive_session_title(path: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut from_user: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let line_type = v.get("type").and_then(|t| t.as_str());
        // Manual title on the session_meta header wins — return immediately.
        if line_type == Some("session_meta") {
            if let Some(t) = v.get("title").and_then(|t| t.as_str()) {
                let t = t.trim();
                if !t.is_empty() {
                    return Some(clean_title(t));
                }
            }
            continue;
        }
        // First user message → title. Desktop tags type:"message"; CLI/headless
        // sessions write bare {role,content} with no type — accept both.
        let is_msg = line_type == Some("message") || line_type.is_none();
        if is_msg && v.get("role").and_then(|r| r.as_str()) == Some("user") && from_user.is_none() {
            if let Some(content) = v.get("content").and_then(|c| c.as_array()) {
                for block in content {
                    if block.get("type").and_then(|t| t.as_str()) == Some("text") {
                        if let Some(txt) = block.get("text").and_then(|t| t.as_str()) {
                            let title = clean_title(txt);
                            if !title.is_empty() {
                                from_user = Some(title);
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    from_user
}

/// Strip a leading <system-reminder>…</system-reminder> block (CLI-created
/// sessions prepend one), take the first non-empty line, truncate to 48 chars
/// (char-safe for CJK).
fn clean_title(raw: &str) -> String {
    let mut s = raw.trim_start();
    if s.starts_with("<system-reminder>") {
        if let Some(end) = s.find("</system-reminder>") {
            s = s[end + "</system-reminder>".len()..].trim_start();
        }
    }
    let first_line = s
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    const MAX: usize = 48;
    let chars: Vec<char> = first_line.chars().collect();
    if chars.len() > MAX {
        let head: String = chars[..MAX].iter().collect();
        format!("{head}…")
    } else {
        first_line.to_string()
    }
}

#[tauri::command]
pub fn list_sessions() -> Result<Vec<SessionMeta>, String> {
    let Some(home) = dirs::home_dir() else {
        return Ok(vec![]);
    };
    let dir = home.join(".deepcode").join("sessions");
    let read = match std::fs::read_dir(&dir) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("read_dir {}: {}", dir.display(), e)),
    };
    let mut selected: HashMap<String, PathBuf> = HashMap::new();
    for entry in read.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let (id, canonical) = if let Some(id) = name.strip_suffix(".v1.jsonl") {
            (id.to_string(), true)
        } else if let Some(id) = name.strip_suffix(".jsonl") {
            (id.to_string(), false)
        } else {
            continue;
        };
        if canonical || !selected.contains_key(&id) {
            selected.insert(id, path);
        }
    }
    let mut out = Vec::new();
    for (id, path) in selected {
        let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
        let updated_at_secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let title = derive_session_title(&path).unwrap_or_else(|| id.clone());
        out.push(SessionMeta {
            id,
            path: path.clone(),
            size_bytes: meta.len(),
            updated_at_secs,
            title,
        });
    }
    out.sort_by_key(|session| std::cmp::Reverse(session.updated_at_secs));
    Ok(out)
}

/// Reject session ids that could escape the sessions directory.
fn safe_session_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(format!("invalid session id: {id}"));
    }
    Ok(())
}

// ── Skills listing ─────────────────────────────────────────────────────
// The Skills screen lists built-in (bundled .app resource) + user + project
// skills. Built-in skills resolve via the Tauri resource dir; user/project from
// fixed ~/.deepcode/skills + <cwd>/.deepcode/skills. Each skill is a directory
// with a SKILL.md (`---` frontmatter + body). Mirrors core's skills/loader.ts.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub description: String,
    pub source: String,
    pub path: String,
    pub body: String,
}

fn unquote(s: &str) -> String {
    s.trim().trim_matches(|c| c == '"' || c == '\'').to_string()
}

/// Extract `name` + `description` from a SKILL.md `---`-fenced frontmatter block.
pub fn parse_skill_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let trimmed = content.trim_start();
    let Some(rest) = trimmed.strip_prefix("---") else {
        return (None, None);
    };
    let Some(end) = rest.find("\n---") else {
        return (None, None);
    };
    let mut name = None;
    let mut description = None;
    for line in rest[..end].lines() {
        if let Some(v) = line.strip_prefix("name:") {
            name = Some(unquote(v));
        } else if let Some(v) = line.strip_prefix("description:") {
            description = Some(unquote(v));
        }
    }
    (name, description)
}

fn collect_skills_from(dir: &std::path::Path, source: &str, out: &mut Vec<SkillInfo>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() {
            continue;
        }
        let skill_md = p.join("SKILL.md");
        let Ok(content) = std::fs::read_to_string(&skill_md) else {
            continue;
        };
        let (name, description) = parse_skill_frontmatter(&content);
        out.push(SkillInfo {
            name: name.unwrap_or_else(|| entry.file_name().to_string_lossy().to_string()),
            description: description.unwrap_or_default(),
            source: source.to_string(),
            path: skill_md.to_string_lossy().to_string(),
            body: content,
        });
    }
}

/// Collect skills from the built-in (optional), user, and project (optional)
/// directories. Pure (takes dirs) so it's unit-testable.
pub fn collect_skills(
    builtin: Option<&std::path::Path>,
    user: &std::path::Path,
    project: Option<&std::path::Path>,
) -> Vec<SkillInfo> {
    let mut out: Vec<SkillInfo> = Vec::new();
    if let Some(b) = builtin {
        collect_skills_from(b, "builtin", &mut out);
    }
    collect_skills_from(user, "user", &mut out);
    if let Some(pr) = project {
        collect_skills_from(pr, "project", &mut out);
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[tauri::command]
pub fn list_skills(app: tauri::AppHandle, cwd: Option<String>) -> Vec<SkillInfo> {
    use tauri::Manager;
    let builtin = app.path().resource_dir().ok().map(|r| r.join("skills"));
    let user = dirs::home_dir()
        .map(|h| h.join(".deepcode").join("skills"))
        .unwrap_or_default();
    let project = cwd.map(|c| std::path::PathBuf::from(c).join(".deepcode").join("skills"));
    collect_skills(builtin.as_deref(), &user, project.as_deref())
}

// ── Serde contract ─────────────────────────────────────────────────────
// AppInfo + SessionMeta are read by tauri-api.ts using snake_case keys
// (home_dir, size_bytes, updated_at_secs). They intentionally do NOT use
// rename_all="camelCase" (unlike the read-only file preview response). Lock
// that so a stray rename_all can't silently break the renderer. See HANDOFF §8a.
#[cfg(test)]
mod contract_tests {
    use super::*;

    fn keys(v: &serde_json::Value) -> Vec<String> {
        v.as_object().unwrap().keys().cloned().collect()
    }

    #[test]
    fn app_info_serializes_snake_case() {
        let v = serde_json::to_value(AppInfo {
            version: "1.0.0".into(),
            platform: "darwin".into(),
            home_dir: Some(std::path::PathBuf::from("/Users/x")),
        })
        .unwrap();
        let k = keys(&v);
        assert!(k.contains(&"home_dir".to_string()), "got {k:?}");
        assert!(
            !k.contains(&"homeDir".to_string()),
            "camelCase leaked: {k:?}"
        );
    }

    #[test]
    fn parse_skill_frontmatter_extracts_name_and_description() {
        let md = "---\nname: greet\ndescription: \"Say hello\"\n---\nBody here\n";
        let (name, desc) = parse_skill_frontmatter(md);
        assert_eq!(name.as_deref(), Some("greet"));
        assert_eq!(desc.as_deref(), Some("Say hello"));
    }

    #[test]
    fn parse_skill_frontmatter_none_without_fence() {
        let (name, desc) = parse_skill_frontmatter("no frontmatter here");
        assert!(name.is_none() && desc.is_none());
    }

    #[test]
    fn session_parser_accepts_both_legacy_formats_and_truncated_tail() {
        let text = concat!(
            "{\"type\":\"session_meta\",\"id\":\"x\"}\n",
            "{\"type\":\"message\",\"role\":\"user\",\"content\":[]}\n",
            "{\"role\":\"assistant\",\"content\":[]}\n",
            "{\"role\":\"assistant\""
        );
        let messages = parse_session_messages(text).unwrap();
        assert_eq!(messages.len(), 2);
    }

    #[test]
    fn session_parser_rejects_middle_corruption() {
        let text = concat!(
            "{\"role\":\"user\",\"content\":[]}\n",
            "{not-json}\n",
            "{\"role\":\"assistant\",\"content\":[]}\n"
        );
        let error = parse_session_messages(text).unwrap_err();
        assert!(error.contains("line 2"), "got {error}");
    }

    #[test]
    fn skill_info_serializes_camel_case() {
        let v = serde_json::to_value(SkillInfo {
            name: "s".into(),
            description: "d".into(),
            source: "builtin".into(),
            path: "/x/SKILL.md".into(),
            body: "b".into(),
        })
        .unwrap();
        let k = keys(&v);
        assert!(
            k.contains(&"name".to_string()) && k.contains(&"source".to_string()),
            "got {k:?}"
        );
    }

    #[test]
    fn collect_skills_reads_builtin_user_project_and_sorts() {
        let root = std::env::temp_dir().join(format!("dc-skills-{}", std::process::id()));
        let mk = |dir: &std::path::Path, name: &str, desc: &str| {
            let sd = dir.join(name);
            std::fs::create_dir_all(&sd).unwrap();
            std::fs::write(
                sd.join("SKILL.md"),
                format!("---\nname: {name}\ndescription: {desc}\n---\nbody-{name}\n"),
            )
            .unwrap();
        };
        let builtin = root.join("builtin");
        let user = root.join("user");
        let project = root.join("project");
        mk(&builtin, "zeta", "builtin one");
        mk(&user, "alpha", "user one");
        mk(&project, "mid", "project one");

        let rows = collect_skills(Some(&builtin), &user, Some(&project));
        std::fs::remove_dir_all(&root).ok();

        // sorted by name → alpha(user), mid(project), zeta(builtin)
        assert_eq!(
            rows.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            vec!["alpha", "mid", "zeta"]
        );
        assert_eq!(rows[0].source, "user");
        assert_eq!(rows[2].source, "builtin");
        assert!(rows[2].body.contains("body-zeta"));
    }

    #[test]
    fn session_meta_serializes_snake_case() {
        let v = serde_json::to_value(SessionMeta {
            id: "s1".into(),
            path: std::path::PathBuf::from("/tmp/s1.jsonl"),
            size_bytes: 42,
            updated_at_secs: 1700,
            title: "s1".into(),
        })
        .unwrap();
        let k = keys(&v);
        assert!(k.contains(&"size_bytes".to_string()), "got {k:?}");
        assert!(k.contains(&"updated_at_secs".to_string()), "got {k:?}");
        assert!(k.contains(&"title".to_string()), "got {k:?}");
        assert!(
            !k.contains(&"sizeBytes".to_string()),
            "camelCase leaked: {k:?}"
        );
    }

    #[test]
    fn clean_title_truncates_and_strips_reminder() {
        assert_eq!(clean_title("制作一个打飞机小游戏"), "制作一个打飞机小游戏");
        assert_eq!(clean_title("  first line\nsecond"), "first line");
        assert_eq!(
            clean_title("<system-reminder>ctx</system-reminder>\nreal prompt"),
            "real prompt"
        );
        // 60 ASCII chars → truncated to 48 + ellipsis
        let long = "a".repeat(60);
        let t = clean_title(&long);
        assert_eq!(t.chars().count(), 49); // 48 + '…'
        assert!(t.ends_with('…'));
    }

    #[test]
    fn derive_title_prefers_meta_then_first_user() {
        use std::io::Write;
        let dir = std::env::temp_dir();
        let pid = std::process::id();

        // A manual title on the meta header wins over the first user message.
        let p1 = dir.join(format!("dc-title-{pid}-a.jsonl"));
        let mut f = std::fs::File::create(&p1).unwrap();
        writeln!(
            f,
            r#"{{"type":"session_meta","id":"x","title":"My Custom Name"}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"type":"message","role":"user","content":[{{"type":"text","text":"the prompt"}}]}}"#
        )
        .unwrap();
        assert_eq!(derive_session_title(&p1).as_deref(), Some("My Custom Name"));

        // No meta title → derive from the first user message (CJK).
        let p2 = dir.join(format!("dc-title-{pid}-b.jsonl"));
        let mut f2 = std::fs::File::create(&p2).unwrap();
        writeln!(f2, r#"{{"type":"session_meta","id":"y"}}"#).unwrap();
        writeln!(
            f2,
            r#"{{"type":"message","role":"user","content":[{{"type":"text","text":"做一个游戏"}}]}}"#
        )
        .unwrap();
        assert_eq!(derive_session_title(&p2).as_deref(), Some("做一个游戏"));

        std::fs::remove_file(&p1).ok();
        std::fs::remove_file(&p2).ok();
    }
}
