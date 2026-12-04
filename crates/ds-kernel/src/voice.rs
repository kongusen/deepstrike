//! Centralized kernel-authored text, meta-tool schemas, and mechanical notices.
//! All strings rendered directly to the model originate here so `kernel_text_tokens`
//! can be accounted for uniformly.

use serde_json::json;

use crate::abi::ToolSchema;

pub const NOTE_TOOL_NAME: &str = "note";
pub const UPDATE_PLAN_TOOL_NAME: &str = "update_plan";
pub const READ_RESULT_TOOL_NAME: &str = "read_result";
pub const SKILL_TOOL_NAME: &str = "skill";
pub const MEMORY_READ_TOOL_NAME: &str = "memory_read";
pub const PROPOSE_MEMORY_TOOL_NAME: &str = "propose_memory";

pub fn is_kernel_meta_tool(name: &str) -> bool {
    matches!(
        name,
        NOTE_TOOL_NAME
            | UPDATE_PLAN_TOOL_NAME
            | READ_RESULT_TOOL_NAME
            | SKILL_TOOL_NAME
            | MEMORY_READ_TOOL_NAME
            | PROPOSE_MEMORY_TOOL_NAME
    )
}

pub fn note_tool_schema(can_propose_memory: bool) -> ToolSchema {
    let extra = if can_propose_memory {
        " For durable rules or preferences that should outlive this task, use propose_memory."
    } else {
        ""
    };
    ToolSchema {
        name: NOTE_TOOL_NAME.to_string(),
        description: format!("Keep concise working notes for this task (never compacted).{extra}"),
        parameters: json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["upsert", "delete"] },
                "id": { "type": "string", "description": "Short stable note identifier." },
                "kind": { "type": "string", "enum": ["state", "rule", "question"] },
                "content": { "type": "string", "description": "Required for upsert." },
                "derived_from": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional tool call_ids this note derives from."
                }
            },
            "required": ["action", "id"]
        }),
    }
}

pub fn update_plan_tool_schema() -> ToolSchema {
    ToolSchema {
        name: UPDATE_PLAN_TOOL_NAME.to_string(),
        description: "Update your task plan and current step.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "plan": { "type": "array", "items": { "type": "string" } },
                "current_step": { "type": "string" }
            }
        }),
    }
}

pub fn read_result_tool_schema() -> ToolSchema {
    ToolSchema {
        name: READ_RESULT_TOOL_NAME.to_string(),
        description: "Read a UTF-8 byte range of an oversized externalized tool result by call_id. Offsets and limits are in bytes, not lines.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "call_id": { "type": "string" },
                "offset": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "0-based UTF-8 byte offset. To continue right after the preview, pass preview_bytes."
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Maximum number of bytes to read (e.g. 4096)."
                }
            },
            "required": ["call_id"]
        }),
    }
}

pub fn skill_tool_schema(skills_xml: &str) -> ToolSchema {
    ToolSchema {
        name: SKILL_TOOL_NAME.to_string(),
        description: format!(
            "Load the full instructions and permitted tools for a declared skill.\n{skills_xml}"
        ),
        parameters: json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Exact skill name from <available_skills>." }
            },
            "required": ["name"]
        }),
    }
}

pub fn memory_read_tool_schema() -> ToolSchema {
    ToolSchema {
        name: MEMORY_READ_TOOL_NAME.to_string(),
        description:
            "Read a durable memory record in full by record_id, or search memory by query."
                .to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "record_id": { "type": "string" },
                "query": { "type": "string" },
                "top_k": { "type": "integer", "minimum": 1, "maximum": 20 }
            }
        }),
    }
}

pub fn propose_memory_tool_schema() -> ToolSchema {
    ToolSchema {
        name: PROPOSE_MEMORY_TOOL_NAME.to_string(),
        description: "Propose a durable preference or active-task record to remember across future runs. Reuse an existing name to update it.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "slot": { "type": "string", "enum": ["preferences", "active_tasks"] },
                "name": { "type": "string", "description": "Short kebab-case key unique within the slot." },
                "summary": { "type": "string", "description": "One-line index summary." },
                "content": { "type": "string", "description": "Full Markdown body." },
                "derived_from": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["slot", "name", "summary", "content"]
        }),
    }
}

pub fn memory_index_line(id: &str, name: &str, kind: &str, summary: &str) -> String {
    format!("[MEMORY id={id} name={name} kind={kind}] {summary}")
}

pub fn external_result_preview(call_id: &str, byte_len: u64, preview: &str) -> String {
    let preview_bytes = preview.len();
    format!(
        "[externalized result call_id={call_id} total_bytes={byte_len} preview_bytes={preview_bytes}; use read_result(call_id=\"{call_id}\", offset={preview_bytes}, limit=4096) to read more]\n{preview}"
    )
}

pub fn unexposed_tool_refusal(name: &str) -> String {
    format!(
        "Tool '{name}' is not available on this turn. Choose from the tools listed in your tools schema."
    )
}

pub fn task_fields_refusal(writer: &str, refused: &[&str], writable: &[&str]) -> String {
    format!(
        "{writer} cannot set task field(s): {}. Writable fields: {}.",
        refused.join(", "),
        writable.join(", ")
    )
}

pub fn note_budget_refusal(requested_tokens: u32, used_tokens: u32, budget_tokens: u32) -> String {
    format!(
        "note write refused: adding/updating this note requires ~{requested_tokens} tokens, bringing notes to {used_tokens}/{budget_tokens} budget. Retire or shorten an existing note first."
    )
}

pub fn unknown_skill_refusal(name: &str) -> String {
    format!("Skill '{name}' is not registered in <available_skills>.")
}

pub fn unknown_handle_refusal(call_id: &str) -> String {
    format!("No externalized result handle exists for call_id '{call_id}'.")
}

pub fn governance_denied_message(reason: &str) -> String {
    format!("tool call denied by governance: {reason}")
}

pub fn approval_denied_message(responder: &str, reason: Option<&str>) -> String {
    match reason {
        Some(r) => format!("approval denied by {responder}: {r}"),
        None => format!("approval denied by {responder}"),
    }
}

pub fn repeat_fuse_denied_message(streak: u32, tool_signature: &str) -> String {
    format!(
        "repeat fuse triggered after {streak} identical turns ({tool_signature}). Change your approach or arguments instead of repeating the same call."
    )
}

pub fn repeat_fuse_final_report_notice(streak: u32) -> String {
    format!(
        "Repeat fuse terminated tool execution after {streak} identical turns without progress. Provide a concise final report of what was completed and what blocked you; tools are now disabled."
    )
}

pub fn compression_summary_line(
    archived_units: usize,
    approx_tokens: u32,
    tools: &[String],
) -> String {
    let tool_list = if tools.is_empty() {
        "none".to_string()
    } else {
        tools.join(", ")
    };
    format!(
        "[context_collapse] archived {archived_units} turn(s) (~{approx_tokens} tokens); tools used: {tool_list}"
    )
}

pub fn micro_excerpt_marker(tool_name: &str, call_id: &str, original_tokens: u32) -> String {
    format!("[excerpted {tool_name} result call_id={call_id} (~{original_tokens} tokens)]")
}

/// Appended to a tool result whose attachments micro-compaction removed.
pub fn attachments_removed_marker(count: usize) -> String {
    let noun = if count == 1 {
        "attachment"
    } else {
        "attachments"
    };
    format!("\n[{count} {noun} removed to save context]")
}

pub fn render_state_turn(
    goal: &str,
    directives: &[String],
    plan: &[String],
    current_step: Option<&str>,
    notes: &[(String, String, String)], // (id, kind, content)
    notices: &[String],
    compression_history: &[String],
) -> String {
    let mut out = String::new();
    out.push_str("[TASK STATE]\n");
    out.push_str("goal: ");
    out.push_str(goal);
    out.push('\n');

    if !directives.is_empty() {
        out.push_str("directives:\n");
        for d in directives {
            out.push_str("  - ");
            out.push_str(d);
            out.push('\n');
        }
    }

    if !plan.is_empty() {
        out.push_str("plan:\n");
        for (idx, step) in plan.iter().enumerate() {
            out.push_str(&format!("  {}. {step}\n", idx + 1));
        }
    }

    if let Some(step) = current_step {
        out.push_str("current_step: ");
        out.push_str(step);
        out.push('\n');
    }

    if !notes.is_empty() {
        out.push_str("notes:\n");
        for (id, kind, content) in notes {
            out.push_str(&format!("  - [{kind}:{id}] {content}\n"));
        }
    }

    if !compression_history.is_empty() {
        out.push_str("compaction_log:\n");
        for line in compression_history {
            out.push_str("  ");
            out.push_str(line);
            out.push('\n');
        }
    }

    if !notices.is_empty() {
        out.push_str("notices:\n");
        for n in notices {
            out.push_str("  - ");
            out.push_str(n);
            out.push('\n');
        }
    }

    out
}
