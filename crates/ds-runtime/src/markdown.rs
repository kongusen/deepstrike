use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use crate::store::AgentStore;
use crate::types::{MemoryDocument, MemorySlot, RuntimeError, UpsertMemoryCmd, UpsertSkillCmd};

/// Render a `MemoryDocument` as human-readable Markdown with YAML frontmatter.
pub fn render_memory_markdown(doc: &MemoryDocument) -> String {
    format!(
        "---\nid: {}\nname: {}\nslot: {}\nsummary: {}\npinned: {}\nrevision: {}\nupdated_by: {}\nupdated_at_ms: {}\n---\n\n{}\n",
        doc.id,
        doc.name,
        doc.slot.as_str(),
        yaml_quote(&doc.summary),
        doc.pinned,
        doc.revision,
        doc.updated_by,
        doc.updated_at_ms,
        doc.body_markdown.trim_end(),
    )
}

fn yaml_quote(s: &str) -> String {
    let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

/// Parse simple `--- ... ---` frontmatter into (key-value map, body markdown).
pub fn parse_frontmatter(raw: &str) -> Result<(BTreeMap<String, String>, String), RuntimeError> {
    let normalized = raw.replace("\r\n", "\n");
    let rest = normalized.strip_prefix("---\n").ok_or_else(|| {
        RuntimeError::InvalidInput("markdown file missing opening '---' frontmatter".into())
    })?;
    let (fm, body) = rest.split_once("\n---\n").ok_or_else(|| {
        RuntimeError::InvalidInput("markdown file missing closing '---' frontmatter".into())
    })?;

    let mut map = BTreeMap::new();
    for line in fm.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once(':') else {
            continue;
        };
        let key = k.trim().to_string();
        let val = unquote(v.trim());
        map.insert(key, val);
    }

    Ok((map, body.trim_start_matches('\n').trim_end().to_string()))
}

fn unquote(v: &str) -> String {
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
        v[1..v.len() - 1].to_string()
    } else {
        v.to_string()
    }
}

fn parse_string_list(raw: &str) -> Vec<String> {
    let t = raw.trim();
    if let Some(inner) = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        inner
            .split(',')
            .map(|s| unquote(s.trim()))
            .filter(|s| !s.is_empty())
            .collect()
    } else if t.is_empty() {
        Vec::new()
    } else {
        vec![unquote(t)]
    }
}

/// Atomically mirror a `MemoryDocument` to `<base_dir>/<slot_dir>/<name>.md`.
pub fn mirror_memory_doc_to_dir(base_dir: &Path, doc: &MemoryDocument) -> Result<(), RuntimeError> {
    let slot_dir = base_dir.join(doc.slot.dir_name());
    fs::create_dir_all(&slot_dir)?;
    let target = slot_dir.join(format!("{}.md", doc.name));
    let tmp = slot_dir.join(format!(".tmp-{}-{}.md", doc.name, uuid::Uuid::new_v4()));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(render_memory_markdown(doc).as_bytes())?;
        f.sync_all()?;
    }
    fs::rename(&tmp, &target)?;
    Ok(())
}

/// Read `<base_dir>/{instructions,preferences,active-tasks,comms-history}/*.md` into the upserts
/// that sync them into an `AgentStore`, in slot order and file-name order within a slot.
pub fn scan_memory_dir(
    tenant_id: &str,
    agent_id: &str,
    base_dir: &Path,
    now_ms: u64,
) -> Result<Vec<UpsertMemoryCmd>, RuntimeError> {
    let mut out = Vec::new();
    for slot in [
        MemorySlot::Instructions,
        MemorySlot::Preferences,
        MemorySlot::ActiveTasks,
        MemorySlot::CommsHistory,
    ] {
        let dir = base_dir.join(slot.dir_name());
        if !dir.exists() {
            continue;
        }
        let mut entries: Vec<_> = fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        entries.sort();

        for path in entries {
            let raw = fs::read_to_string(&path)?;
            let (meta, body) = parse_frontmatter(&raw)?;
            let fallback_name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("unnamed")
                .to_string();
            let name = meta.get("name").cloned().unwrap_or(fallback_name);
            let summary = meta.get("summary").cloned().unwrap_or_else(|| name.clone());
            let pinned = meta.get("pinned").is_some_and(|v| v == "true");
            out.push(UpsertMemoryCmd {
                tenant_id: tenant_id.to_string(),
                agent_id: agent_id.to_string(),
                slot,
                name,
                summary,
                body_markdown: body,
                pinned,
                source_run_id: None,
                updated_by: "human".into(),
                expected_revision: None,
                lease: None,
                now_ms,
            });
        }
    }
    Ok(out)
}

/// Scan `<base_dir>/{instructions,preferences,active-tasks,comms-history}/*.md` and sync into `AgentStore`.
pub fn sync_memory_dir_to_store(
    store: &dyn AgentStore,
    tenant_id: &str,
    agent_id: &str,
    base_dir: &Path,
    now_ms: u64,
) -> Result<usize, RuntimeError> {
    let cmds = scan_memory_dir(tenant_id, agent_id, base_dir, now_ms)?;
    let synced = cmds.len();
    for cmd in cmds {
        store.upsert_memory(cmd)?;
    }
    Ok(synced)
}

/// Read `<skills_dir>/*/SKILL.md` into the upserts that load them into `skill_documents`, in
/// directory-name order.
pub fn scan_skills_dir(
    tenant_id: &str,
    scope_id: &str,
    skills_dir: &Path,
    now_ms: u64,
) -> Result<Vec<UpsertSkillCmd>, RuntimeError> {
    if !skills_dir.exists() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let mut dirs: Vec<_> = fs::read_dir(skills_dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();

    for dir in dirs {
        let skill_file = dir.join("SKILL.md");
        if !skill_file.exists() {
            continue;
        }
        let raw = fs::read_to_string(&skill_file)?;
        let (meta, body) = parse_frontmatter(&raw)?;
        let fallback = dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("skill")
            .to_string();
        let name = meta.get("name").cloned().unwrap_or(fallback);
        let description = meta
            .get("description")
            .cloned()
            .unwrap_or_else(|| format!("Skill {name}"));
        let when_to_use = meta.get("when_to_use").cloned();
        let allowed_tools = meta
            .get("allowed_tools")
            .map(|s| parse_string_list(s))
            .unwrap_or_default();
        let lease_turns = meta
            .get("lease_turns")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(8);

        out.push(UpsertSkillCmd {
            tenant_id: tenant_id.to_string(),
            scope_id: scope_id.to_string(),
            name,
            description,
            when_to_use,
            allowed_tools,
            lease_turns,
            body_markdown: body,
            enabled: true,
            now_ms,
        });
    }
    Ok(out)
}

/// Scan `<skills_dir>/*/SKILL.md` and upsert into `skill_documents`.
pub fn load_skills_from_dir(
    store: &dyn AgentStore,
    tenant_id: &str,
    scope_id: &str,
    skills_dir: &Path,
    now_ms: u64,
) -> Result<usize, RuntimeError> {
    let cmds = scan_skills_dir(tenant_id, scope_id, skills_dir, now_ms)?;
    let loaded = cmds.len();
    for cmd in cmds {
        store.upsert_skill(cmd)?;
    }
    Ok(loaded)
}
