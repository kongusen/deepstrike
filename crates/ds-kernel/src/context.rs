use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use ds_tokenizer::{Tokenizer, TokenizerBackend};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::abi::{
    ArchiveBatch, Attachment, ContextConfig, ExternalHandle, KernelFault, MemoryIndexEntry,
    PrefixFingerprint, PreparedRequest, PromptBudgetConfig, SkillMetadata, StoredToolResult,
    ToolCall, ToolSchema, TurnMessage, attachments_tokens,
};
use crate::governance::GovernancePipeline;
use crate::taint::TaintLatch;
use crate::voice;

static TOKENIZER: OnceLock<Tokenizer> = OnceLock::new();

pub fn count_tokens(text: &str) -> u32 {
    if text.is_empty() {
        return 0;
    }
    TOKENIZER
        .get_or_init(|| {
            #[cfg(feature = "cl100k")]
            {
                Tokenizer::new(TokenizerBackend::Cl100k)
            }
            #[cfg(not(feature = "cl100k"))]
            {
                Tokenizer::new(TokenizerBackend::Heuristic)
            }
        })
        .count(text)
}

/// Changes whenever the tool list sent to the provider changes, in content or order.
pub fn tools_hash(tools: &[ToolSchema]) -> String {
    sha256_hex(serde_json::to_string(tools).unwrap_or_default().as_bytes())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub fn validate_context_config(cfg: &ContextConfig) -> Result<(), KernelFault> {
    if cfg.max_tokens == 0 {
        return Err(KernelFault::InvalidConfig(
            "context.max_tokens must be > 0".into(),
        ));
    }
    let ordered = cfg.target_after_compress > 0.0
        && cfg.target_after_compress < cfg.micro_threshold
        && cfg.micro_threshold < cfg.collapse_threshold
        && cfg.collapse_threshold < cfg.auto_threshold
        && cfg.auto_threshold < cfg.renewal_threshold
        && cfg.renewal_threshold <= 1.0;
    if !ordered {
        return Err(KernelFault::InvalidConfig(
            "context thresholds must satisfy 0 < target_after_compress < micro < collapse < auto < renewal <= 1.0".into(),
        ));
    }
    Ok(())
}

// ── Authority & TaskState ───────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Authority {
    Kernel,
    Host,
    Model,
}

impl Authority {
    pub fn label(self) -> &'static str {
        match self {
            Self::Kernel => "kernel",
            Self::Host => "host",
            Self::Model => "model",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskField {
    Plan,
    CurrentStep,
    Directives,
    PreservedRefs,
}

impl TaskField {
    pub const ALL: [TaskField; 4] = [
        Self::Plan,
        Self::CurrentStep,
        Self::Directives,
        Self::PreservedRefs,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::CurrentStep => "current_step",
            Self::Directives => "directives",
            Self::PreservedRefs => "preserved_refs",
        }
    }

    pub fn writable_by(self, writer: Authority) -> bool {
        match writer {
            Authority::Kernel | Authority::Host => true,
            Authority::Model => matches!(self, Self::Plan | Self::CurrentStep),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskUpdateInput {
    pub plan: Option<Vec<String>>,
    pub current_step: Option<String>,
    pub directives: Option<Vec<String>>,
    pub preserved_refs: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskState {
    pub goal: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub goal_attachments: Vec<Attachment>,
    pub directives: Vec<String>,
    pub plan: Vec<String>,
    pub current_step: Option<String>,
    pub preserved_refs: BTreeSet<String>,
}

impl TaskState {
    pub fn new(goal: String, directives: Vec<String>) -> Self {
        Self {
            goal,
            goal_attachments: Vec::new(),
            directives,
            plan: Vec::new(),
            current_step: None,
            preserved_refs: BTreeSet::new(),
        }
    }

    pub fn apply_update(
        &mut self,
        update: TaskUpdateInput,
        writer: Authority,
    ) -> Result<(), String> {
        let mut present = Vec::new();
        if update.plan.is_some() {
            present.push(TaskField::Plan);
        }
        if update.current_step.is_some() {
            present.push(TaskField::CurrentStep);
        }
        if update.directives.is_some() {
            present.push(TaskField::Directives);
        }
        if update.preserved_refs.is_some() {
            present.push(TaskField::PreservedRefs);
        }

        let refused: Vec<&str> = present
            .iter()
            .filter(|f| !f.writable_by(writer))
            .map(|f| f.label())
            .collect();
        if !refused.is_empty() {
            let writable: Vec<&str> = TaskField::ALL
                .iter()
                .filter(|f| f.writable_by(writer))
                .map(|f| f.label())
                .collect();
            return Err(voice::task_fields_refusal(
                writer.label(),
                &refused,
                &writable,
            ));
        }

        if let Some(plan) = update.plan {
            self.plan = plan;
        }
        if let Some(step) = update.current_step {
            self.current_step = Some(step);
        }
        if let Some(directives) = update.directives {
            self.directives = directives;
        }
        if let Some(refs) = update.preserved_refs {
            self.preserved_refs = refs.into_iter().collect();
        }
        Ok(())
    }
}

// ── Notes (Model-Led Working Memory, Never Compacted) ───────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteEntry {
    pub id: String,
    pub kind: String,
    pub content: String,
    pub derived_from: Vec<String>,
    pub tokens: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotesStore {
    pub budget_tokens: u32,
    pub notes: BTreeMap<String, NoteEntry>,
}

impl NotesStore {
    pub fn new(budget_tokens: u32) -> Self {
        Self {
            budget_tokens,
            notes: BTreeMap::new(),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.budget_tokens > 0
    }

    pub fn used_tokens(&self) -> u32 {
        self.notes.values().map(|n| n.tokens).sum()
    }

    pub fn upsert(
        &mut self,
        id: String,
        kind: String,
        content: String,
        derived_from: Vec<String>,
    ) -> Result<String, String> {
        let new_tokens = count_tokens(&format!("[{kind}:{id}] {content}")).max(1);
        let old_tokens = self.notes.get(&id).map(|n| n.tokens).unwrap_or(0);
        let projected = self
            .used_tokens()
            .saturating_sub(old_tokens)
            .saturating_add(new_tokens);
        if projected > self.budget_tokens {
            return Err(voice::note_budget_refusal(
                new_tokens,
                projected,
                self.budget_tokens,
            ));
        }
        self.notes.insert(
            id.clone(),
            NoteEntry {
                id: id.clone(),
                kind,
                content,
                derived_from,
                tokens: new_tokens,
            },
        );
        Ok(format!(
            "note '{id}' saved ({projected}/{} tokens used)",
            self.budget_tokens
        ))
    }

    pub fn delete(&mut self, id: &str) -> Result<String, String> {
        if self.notes.remove(id).is_some() {
            Ok(format!("note '{id}' retired"))
        } else {
            Err(format!("note '{id}' does not exist"))
        }
    }

    pub fn render_items(&self) -> Vec<(String, String, String)> {
        self.notes
            .values()
            .map(|n| (n.id.clone(), n.kind.clone(), n.content.clone()))
            .collect()
    }
}

// ── Knowledge Partition (K1 / K2 / K3) ──────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeEntry {
    pub key: String,
    pub content: String,
    pub pinned: bool,
    pub is_skill: bool,
    pub inserted_seq: u64,
    #[serde(default)]
    pub pending_upsert: Option<String>,
    #[serde(default)]
    pub pending_pinned: Option<bool>,
    #[serde(default)]
    pub pending_remove: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveSkill {
    pub name: String,
    pub remaining_lease_turns: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillCatalog {
    pub available: BTreeMap<String, SkillMetadata>,
}

impl SkillCatalog {
    pub fn new(skills: Vec<SkillMetadata>) -> Self {
        let mut available = BTreeMap::new();
        for s in skills {
            available.insert(s.name.clone(), s);
        }
        Self { available }
    }

    pub fn is_empty(&self) -> bool {
        self.available.is_empty()
    }

    pub fn get(&self, name: &str) -> Option<&SkillMetadata> {
        self.available.get(name)
    }

    pub fn build_tool_schema(&self) -> Option<ToolSchema> {
        if self.available.is_empty() {
            return None;
        }
        let mut xml = String::from("<available_skills>\n");
        for meta in self.available.values() {
            xml.push_str(&format!(
                "  <skill>\n    <name>{}</name>\n    <description>{}</description>\n",
                meta.name, meta.description
            ));
            if let Some(ref w) = meta.when_to_use {
                xml.push_str(&format!("    <when_to_use>{w}</when_to_use>\n"));
            }
            xml.push_str("  </skill>\n");
        }
        xml.push_str("</available_skills>");
        Some(voice::skill_tool_schema(&xml))
    }
}

// ── Atomic History TurnUnits ────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TurnUnit {
    pub id: u64,
    #[serde(default)]
    pub user_message: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub user_attachments: Vec<Attachment>,
    #[serde(default)]
    pub assistant_content: String,
    #[serde(default)]
    pub tool_calls: Vec<ToolCall>,
    #[serde(default)]
    pub replay_envelope: Option<serde_json::Value>,
    #[serde(default)]
    pub tool_results: Vec<StoredToolResult>,
    #[serde(default)]
    pub compacted_micro: bool,
    /// The run was tainted when this unit was recorded, so its assistant text may echo
    /// untrusted content. Findings carried from it keep the mark.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tainted: bool,
}

/// The model's own text from an archived turn, kept across compaction.
///
/// `tainted` findings were written while untrusted content was in context. They are rendered
/// apart from clean findings and framed as data, so an instruction a tool result smuggled into
/// the model's prose does not come back with the authority of the model's own conclusions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CarriedFinding {
    pub text: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tainted: bool,
}

impl<'de> Deserialize<'de> for CarriedFinding {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Snapshots before v0.3.3 stored findings as bare strings.
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Repr {
            Text(String),
            Full {
                text: String,
                #[serde(default)]
                tainted: bool,
            },
        }
        Ok(match Repr::deserialize(d)? {
            Repr::Text(text) => CarriedFinding {
                text,
                tainted: false,
            },
            Repr::Full { text, tainted } => CarriedFinding { text, tainted },
        })
    }
}

impl TurnUnit {
    pub fn to_messages(&self) -> Vec<TurnMessage> {
        let mut msgs = Vec::new();
        if let Some(ref u) = self.user_message {
            msgs.push(TurnMessage::User {
                content: u.clone(),
                attachments: self.user_attachments.clone(),
            });
        }
        if !self.assistant_content.is_empty()
            || !self.tool_calls.is_empty()
            || self.replay_envelope.is_some()
        {
            msgs.push(TurnMessage::Assistant {
                content: self.assistant_content.clone(),
                tool_calls: self.tool_calls.clone(),
                replay_envelope: self.replay_envelope.clone(),
            });
        }
        for r in &self.tool_results {
            msgs.push(TurnMessage::Tool {
                call_id: r.call_id.clone(),
                tool_name: r.tool_name.clone(),
                content: r.content.clone(),
                is_error: r.is_error,
                attachments: r.attachments.clone(),
            });
        }
        msgs
    }

    pub fn estimate_tokens(&self) -> u32 {
        let mut t = 0u32;
        if let Some(ref u) = self.user_message {
            t = t.saturating_add(count_tokens(u)).saturating_add(4);
        }
        t = t.saturating_add(attachments_tokens(&self.user_attachments));
        t = t
            .saturating_add(count_tokens(&self.assistant_content))
            .saturating_add(4);
        for c in &self.tool_calls {
            t = t
                .saturating_add(count_tokens(&c.name))
                .saturating_add(count_tokens(&c.arguments.to_string()))
                .saturating_add(8);
        }
        for r in &self.tool_results {
            t = t
                .saturating_add(count_tokens(&r.content))
                .saturating_add(attachments_tokens(&r.attachments))
                .saturating_add(6);
        }
        t
    }

    pub fn fingerprint(&self) -> String {
        let bytes = serde_json::to_vec(&self.to_messages()).unwrap_or_default();
        sha256_hex(&bytes)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextSnapshot {
    pub system_stable: String,
    pub knowledge: BTreeMap<String, KnowledgeEntry>,
    pub next_knowledge_seq: u64,
    pub next_turn_unit_id: u64,
    pub turns: Vec<TurnUnit>,
    pub task_state: TaskState,
    pub notes: NotesStore,
    pub handles: BTreeMap<String, ExternalHandle>,
    pub read_result_offered: bool,
    pub active_skills: BTreeMap<String, ActiveSkill>,
    pub notices: Vec<String>,
    pub compression_history: Vec<String>,
    /// The model's own text from archived turns, kept so its conclusions survive compaction.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub carried_findings: Vec<CarriedFinding>,
    pub last_knowledge_budget_alert_gen: Option<String>,
    /// Kernel tools the policy denies are hidden, like host tools. False in snapshots written
    /// before this rule: their requests must render as recorded, or replaying one is refused.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub governed_kernel_tools: bool,
    /// Monotonic (INV-11): set once the host reports untrusted content entered the run.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tainted: bool,
    /// `tainted` was set after the last step, so its observation is still due after a restore.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub taint_unreported: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CompactionReport {
    pub archive_batch: Option<ArchiveBatch>,
    pub tier: Option<&'static str>,
    pub tokens_freed: u32,
    pub knowledge_budget_exceeded: Option<(u32, u32)>,
}

#[derive(Debug, Clone)]
pub struct ContextManager {
    config: ContextConfig,
    prompt_budget: PromptBudgetConfig,
    system_stable: String,
    knowledge: BTreeMap<String, KnowledgeEntry>,
    next_knowledge_seq: u64,
    next_turn_unit_id: u64,
    turns: Vec<TurnUnit>,
    task_state: TaskState,
    notes: NotesStore,
    handles: BTreeMap<String, ExternalHandle>,
    read_result_offered: bool,
    governed_kernel_tools: bool,
    skill_catalog: SkillCatalog,
    active_skills: BTreeMap<String, ActiveSkill>,
    notices: Vec<String>,
    compression_history: Vec<String>,
    carried_findings: Vec<CarriedFinding>,
    /// The taint the current step works with; follows `taint_latch` between steps.
    tainted: bool,
    taint_latch: TaintLatch,
    memory_writes_enabled: bool,
    has_memory_store: bool,
    last_knowledge_budget_alert_gen: Option<String>,
}

impl ContextManager {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        config: ContextConfig,
        prompt_budget: PromptBudgetConfig,
        system_prompt: String,
        goal: String,
        directives: Vec<String>,
        initial_knowledge: Vec<crate::abi::InitialKnowledgeItem>,
        memory_index: Vec<MemoryIndexEntry>,
        memory_writes_enabled: bool,
        skills: Vec<SkillMetadata>,
    ) -> Self {
        let mut mgr = Self {
            notes: NotesStore::new(config.notes_budget_tokens),
            config,
            prompt_budget,
            system_stable: system_prompt,
            knowledge: BTreeMap::new(),
            next_knowledge_seq: 1,
            next_turn_unit_id: 1,
            turns: Vec::new(),
            task_state: TaskState::new(goal, directives),
            handles: BTreeMap::new(),
            read_result_offered: false,
            governed_kernel_tools: true,
            skill_catalog: SkillCatalog::new(skills),
            active_skills: BTreeMap::new(),
            notices: Vec::new(),
            compression_history: Vec::new(),
            carried_findings: Vec::new(),
            tainted: false,
            taint_latch: TaintLatch::default(),
            memory_writes_enabled,
            has_memory_store: !memory_index.is_empty() || memory_writes_enabled,
            last_knowledge_budget_alert_gen: None,
        };

        for item in initial_knowledge {
            mgr.append_or_defer_knowledge(item.key, item.content, item.pinned, false);
        }
        for mem in memory_index {
            let line = voice::memory_index_line(&mem.id, &mem.name, &mem.kind, &mem.summary);
            mgr.append_or_defer_knowledge(format!("memory:{}", mem.id), line, false, false);
        }
        mgr
    }

    pub fn restore(
        config: ContextConfig,
        prompt_budget: PromptBudgetConfig,
        memory_writes_enabled: bool,
        has_memory_index: bool,
        skills: Vec<SkillMetadata>,
        snap: ContextSnapshot,
    ) -> Self {
        Self {
            config,
            prompt_budget,
            system_stable: snap.system_stable,
            knowledge: snap.knowledge,
            next_knowledge_seq: snap.next_knowledge_seq,
            next_turn_unit_id: snap.next_turn_unit_id,
            turns: snap.turns,
            task_state: snap.task_state,
            notes: snap.notes,
            handles: snap.handles,
            read_result_offered: snap.read_result_offered,
            governed_kernel_tools: snap.governed_kernel_tools,
            skill_catalog: SkillCatalog::new(skills),
            active_skills: snap.active_skills,
            notices: snap.notices,
            compression_history: snap.compression_history,
            carried_findings: snap.carried_findings,
            tainted: snap.tainted && !snap.taint_unreported,
            taint_latch: TaintLatch::new(snap.tainted),
            memory_writes_enabled,
            has_memory_store: has_memory_index || memory_writes_enabled,
            last_knowledge_budget_alert_gen: snap.last_knowledge_budget_alert_gen,
        }
    }

    pub fn snapshot(&self) -> ContextSnapshot {
        ContextSnapshot {
            system_stable: self.system_stable.clone(),
            knowledge: self.knowledge.clone(),
            next_knowledge_seq: self.next_knowledge_seq,
            next_turn_unit_id: self.next_turn_unit_id,
            turns: self.turns.clone(),
            task_state: self.task_state.clone(),
            notes: self.notes.clone(),
            handles: self.handles.clone(),
            read_result_offered: self.read_result_offered,
            governed_kernel_tools: self.governed_kernel_tools,
            active_skills: self.active_skills.clone(),
            notices: self.notices.clone(),
            compression_history: self.compression_history.clone(),
            carried_findings: self.carried_findings.clone(),
            last_knowledge_budget_alert_gen: self.last_knowledge_budget_alert_gen.clone(),
            tainted: self.taint_latch.is_set(),
            taint_unreported: self.taint_latch.is_set() && !self.tainted,
        }
    }

    pub fn taint(&self) -> &TaintLatch {
        &self.taint_latch
    }

    /// Use the host's latch from now on. Taint on either side survives.
    pub fn share_taint(&mut self, latch: TaintLatch) {
        if self.taint_latch.is_set() {
            latch.mark();
        }
        self.taint_latch = latch;
    }

    /// Take over what the latch says. Returns `true` only when this call flipped it.
    pub fn record_taint(&mut self) -> bool {
        self.taint_latch.is_set() && !std::mem::replace(&mut self.tainted, true)
    }

    pub fn notes_enabled(&self) -> bool {
        self.notes.is_enabled()
    }

    pub fn upsert_note(
        &mut self,
        id: String,
        kind: String,
        content: String,
        derived_from: Vec<String>,
    ) -> Result<String, String> {
        self.notes.upsert(id, kind, content, derived_from)
    }

    pub fn delete_note(&mut self, id: &str) -> Result<String, String> {
        self.notes.delete(id)
    }

    pub fn apply_task_update(
        &mut self,
        update: TaskUpdateInput,
        writer: Authority,
    ) -> Result<(), String> {
        self.task_state.apply_update(update, writer)
    }

    pub fn push_notice(&mut self, text: String) {
        self.notices.push(text);
    }

    pub fn drain_notices(&mut self) -> Vec<String> {
        std::mem::take(&mut self.notices)
    }

    pub fn register_handle(&mut self, call_id: String, handle: ExternalHandle) {
        self.handles.insert(call_id, handle);
        self.offer_read_result();
    }

    /// Offer `read_result` for the rest of the run.
    pub fn offer_read_result(&mut self) {
        self.read_result_offered = true;
    }

    pub fn get_handle(&self, call_id_or_ref: &str) -> Option<&ExternalHandle> {
        self.handles
            .get(call_id_or_ref)
            .or_else(|| self.handles.values().find(|h| h.blob_ref == call_id_or_ref))
    }

    pub fn skill_catalog(&self) -> &SkillCatalog {
        &self.skill_catalog
    }

    pub fn activate_skill(&mut self, name: &str, body: String) -> Option<u32> {
        let meta = self.skill_catalog.get(name)?.clone();
        let key = format!("skill:{name}");
        self.append_or_defer_knowledge(key, body, false, true);
        self.active_skills.insert(
            name.to_string(),
            ActiveSkill {
                name: name.to_string(),
                remaining_lease_turns: meta.lease_turns,
            },
        );
        meta.lease_turns
    }

    pub fn deactivate_skill(&mut self, name: &str) -> bool {
        let removed = self.active_skills.remove(name).is_some();
        if removed {
            self.remove_knowledge(&format!("skill:{name}"));
        }
        removed
    }

    /// K3: decrement active skill leases on each turn boundary; expired skills are marked
    /// for K1 boundary removal and immediately drop their temporary tools.
    pub fn sweep_expired_skill_leases(&mut self) -> Vec<String> {
        let mut expired = Vec::new();
        for (name, active) in &mut self.active_skills {
            if let Some(ref mut rem) = active.remaining_lease_turns {
                if *rem <= 1 {
                    expired.push(name.clone());
                } else {
                    *rem -= 1;
                }
            }
        }
        for name in &expired {
            self.active_skills.remove(name);
            self.remove_knowledge(&format!("skill:{name}"));
        }
        expired
    }

    /// K1: Appends on new keys take effect immediately (extending prefix without breaking cache).
    /// Updates on an existing key are deferred until the next compaction/renewal boundary.
    pub fn append_or_defer_knowledge(
        &mut self,
        key: String,
        content: String,
        pinned: bool,
        is_skill: bool,
    ) {
        if let Some(existing) = self.knowledge.get_mut(&key) {
            if existing.content == content && existing.pinned == pinned && !existing.pending_remove
            {
                return;
            }
            existing.pending_upsert = Some(content);
            existing.pending_pinned = Some(pinned);
            existing.pending_remove = false;
            existing.is_skill = existing.is_skill || is_skill;
        } else {
            let seq = self.next_knowledge_seq;
            self.next_knowledge_seq += 1;
            self.knowledge.insert(
                key.clone(),
                KnowledgeEntry {
                    key,
                    content,
                    pinned,
                    is_skill,
                    inserted_seq: seq,
                    pending_upsert: None,
                    pending_pinned: None,
                    pending_remove: false,
                },
            );
        }
    }

    /// K1: Removals are deferred until the next compaction/renewal boundary.
    pub fn remove_knowledge(&mut self, key: &str) -> bool {
        if let Some(entry) = self.knowledge.get_mut(key) {
            entry.pending_remove = true;
            entry.pending_upsert = None;
            true
        } else {
            false
        }
    }

    /// Apply K1 deferred upserts/removals and K2 budget eviction at a boundary.
    pub fn apply_boundary_sweeps(&mut self) -> Option<(u32, u32)> {
        let remove_keys: Vec<String> = self
            .knowledge
            .iter()
            .filter(|(_, e)| e.pending_remove)
            .map(|(k, _)| k.clone())
            .collect();
        for k in remove_keys {
            self.knowledge.remove(&k);
        }

        for entry in self.knowledge.values_mut() {
            if let Some(new_content) = entry.pending_upsert.take() {
                entry.content = new_content;
            }
            if let Some(new_pinned) = entry.pending_pinned.take() {
                entry.pinned = new_pinned;
            }
        }

        if self.config.knowledge_budget_ratio <= 0.0 {
            return None;
        }
        let budget = (self.config.max_tokens as f64 * self.config.knowledge_budget_ratio) as u32;
        let used = count_tokens(&self.render_system_knowledge());
        if used <= budget {
            return None;
        }

        let alert = if self.last_knowledge_budget_alert_gen.as_deref()
            != Some(&sha256_hex(self.render_system_knowledge().as_bytes()))
        {
            Some((used, budget))
        } else {
            None
        };

        // K2: evict oldest unpinned, non-skill entries until within budget.
        let mut candidates: Vec<(u64, String)> = self
            .knowledge
            .values()
            .filter(|e| !e.pinned && !e.is_skill)
            .map(|e| (e.inserted_seq, e.key.clone()))
            .collect();
        candidates.sort_by_key(|(seq, _)| *seq);

        for (_, key) in candidates {
            if count_tokens(&self.render_system_knowledge()) <= budget {
                break;
            }
            self.knowledge.remove(&key);
        }

        self.last_knowledge_budget_alert_gen =
            Some(sha256_hex(self.render_system_knowledge().as_bytes()));
        alert
    }

    /// Attach the goal's attachments; providers send them with the state turn.
    pub fn set_goal_attachments(&mut self, attachments: Vec<Attachment>) {
        self.task_state.goal_attachments = attachments;
    }

    /// Seed earlier conversation as turn units ahead of the run's own turns.
    ///
    /// A user message opens a unit. An assistant message joins the open unit when that unit has no
    /// assistant reply yet, and opens a new unit otherwise. A tool message must answer a tool call
    /// of the open unit's assistant message, and each such call must be answered exactly once.
    pub fn seed_history(&mut self, history: Vec<TurnMessage>) -> Result<(), String> {
        let mut units: Vec<TurnUnit> = Vec::new();
        let mut open: Option<TurnUnit> = None;
        let new_unit = |id: u64| TurnUnit {
            id,
            user_message: None,
            user_attachments: Vec::new(),
            assistant_content: String::new(),
            tool_calls: Vec::new(),
            replay_envelope: None,
            tool_results: Vec::new(),
            compacted_micro: false,
            tainted: false,
        };
        let mut next_id = self.next_turn_unit_id;

        for (idx, msg) in history.into_iter().enumerate() {
            match msg {
                TurnMessage::User {
                    content,
                    attachments,
                } => {
                    for a in &attachments {
                        a.validate().map_err(|e| format!("history[{idx}]: {e}"))?;
                    }
                    if let Some(unit) = open.take() {
                        units.push(unit);
                    }
                    let mut unit = new_unit(next_id);
                    next_id += 1;
                    unit.user_message = Some(content);
                    unit.user_attachments = attachments;
                    open = Some(unit);
                }
                TurnMessage::Assistant {
                    content,
                    tool_calls,
                    replay_envelope,
                } => {
                    let joins_open = open.as_ref().is_some_and(|u| {
                        u.user_message.is_some()
                            && u.assistant_content.is_empty()
                            && u.tool_calls.is_empty()
                            && u.replay_envelope.is_none()
                            && u.tool_results.is_empty()
                    });
                    if !joins_open {
                        if let Some(unit) = open.take() {
                            units.push(unit);
                        }
                        open = Some(new_unit(next_id));
                        next_id += 1;
                    }
                    let unit = open.as_mut().expect("unit opened above");
                    unit.assistant_content = content;
                    unit.tool_calls = tool_calls;
                    unit.replay_envelope = replay_envelope;
                }
                TurnMessage::Tool {
                    call_id,
                    tool_name,
                    content,
                    is_error,
                    attachments,
                } => {
                    for a in &attachments {
                        a.validate().map_err(|e| format!("history[{idx}]: {e}"))?;
                    }
                    let unit = open.as_mut().ok_or_else(|| {
                        format!("history[{idx}]: tool message '{call_id}' has no assistant tool call before it")
                    })?;
                    if !unit.tool_calls.iter().any(|c| c.id == call_id) {
                        return Err(format!(
                            "history[{idx}]: tool message '{call_id}' answers no tool call of the assistant message before it"
                        ));
                    }
                    if unit.tool_results.iter().any(|r| r.call_id == call_id) {
                        return Err(format!(
                            "history[{idx}]: tool call '{call_id}' is answered twice"
                        ));
                    }
                    unit.tool_results.push(StoredToolResult {
                        call_id,
                        tool_name,
                        content,
                        is_error,
                        external_handle: None,
                        attachments,
                    });
                }
            }
        }
        if let Some(unit) = open.take() {
            units.push(unit);
        }
        for unit in &units {
            for call in &unit.tool_calls {
                if !unit.tool_results.iter().any(|r| r.call_id == call.id) {
                    return Err(format!(
                        "history: tool call '{}' has no tool message",
                        call.id
                    ));
                }
            }
        }

        self.next_turn_unit_id = next_id;
        self.turns.extend(units);
        Ok(())
    }

    pub fn push_turn_unit(
        &mut self,
        user_message: Option<String>,
        assistant_content: String,
        tool_calls: Vec<ToolCall>,
        replay_envelope: Option<serde_json::Value>,
        tool_results: Vec<StoredToolResult>,
    ) {
        let id = self.next_turn_unit_id;
        self.next_turn_unit_id += 1;
        self.turns.push(TurnUnit {
            id,
            user_message,
            user_attachments: Vec::new(),
            assistant_content,
            tool_calls,
            replay_envelope,
            tool_results,
            compacted_micro: false,
            tainted: self.tainted,
        });
    }

    /// Visible prior messages retained after compaction. The last unit is the current final
    /// answer. Its goal lives in RunConfig, outside the tool turns, so append that pair last.
    pub(crate) fn conversation_history(&self) -> Vec<TurnMessage> {
        let mut messages = Vec::new();
        if let Some((_, previous)) = self.turns.split_last() {
            for unit in previous {
                if let Some(content) = &unit.user_message {
                    messages.push(TurnMessage::User {
                        content: content.clone(),
                        attachments: unit.user_attachments.clone(),
                    });
                }
                if unit.tool_calls.is_empty()
                    && unit.tool_results.is_empty()
                    && !unit.assistant_content.is_empty()
                {
                    messages.push(TurnMessage::Assistant {
                        content: unit.assistant_content.clone(),
                        tool_calls: Vec::new(),
                        replay_envelope: None,
                    });
                }
            }
        }
        messages
    }

    pub fn append_final_assistant_only(&mut self, content: String) {
        let id = self.next_turn_unit_id;
        self.next_turn_unit_id += 1;
        self.turns.push(TurnUnit {
            id,
            user_message: None,
            user_attachments: Vec::new(),
            assistant_content: content,
            tool_calls: Vec::new(),
            replay_envelope: None,
            tool_results: Vec::new(),
            compacted_micro: false,
            tainted: self.tainted,
        });
    }

    pub fn exposed_tools(
        &self,
        base_tools: &[ToolSchema],
        exposure_baseline: Option<&[String]>,
        governance: &GovernancePipeline,
        allow_tools: bool,
    ) -> Vec<ToolSchema> {
        if !allow_tools {
            return Vec::new();
        }
        let mut allowed_by_skill: BTreeSet<String> = BTreeSet::new();
        for active_name in self.active_skills.keys() {
            if let Some(meta) = self.skill_catalog.get(active_name) {
                for t in &meta.allowed_tools {
                    allowed_by_skill.insert(t.clone());
                }
            }
        }
        let baseline_set: Option<BTreeSet<&str>> =
            exposure_baseline.map(|list| list.iter().map(String::as_str).collect());

        // Exposed = ((Baseline or Ceiling) ∪ ActiveSkillAllowed) ∩ Ceiling \ StaticDeniedOrVetoed ∪ (KernelMetaTools \ StaticDeniedOrVetoed)
        let mut out: BTreeMap<String, ToolSchema> = BTreeMap::new();
        for tool in base_tools {
            if governance.hide_denied_tools && governance.denies_tool(&tool.name) {
                continue;
            }
            if let Some(ref baseline) = baseline_set {
                if !baseline.contains(tool.name.as_str()) && !allowed_by_skill.contains(&tool.name)
                {
                    continue;
                }
            }
            out.insert(tool.name.clone(), tool.clone());
        }

        // Kernel meta-tools. `note` and `update_plan` only touch the run's own state and are not
        // governed. The others are, so one the policy always denies must not be offered.
        let hidden = |name: &str| {
            self.governed_kernel_tools
                && governance.hide_denied_tools
                && governance.denies_tool(name)
        };
        if self.notes.is_enabled() {
            let s = voice::note_tool_schema(self.memory_writes_enabled);
            out.entry(s.name.clone()).or_insert(s);
        }
        let plan_schema = voice::update_plan_tool_schema();
        out.entry(plan_schema.name.clone()).or_insert(plan_schema);

        if self.read_result_offered && !hidden(voice::READ_RESULT_TOOL_NAME) {
            let s = voice::read_result_tool_schema();
            out.entry(s.name.clone()).or_insert(s);
        }
        if let Some(skill_schema) = self.skill_catalog.build_tool_schema()
            && !hidden(voice::SKILL_TOOL_NAME)
        {
            out.entry(skill_schema.name.clone()).or_insert(skill_schema);
        }
        if self.has_memory_store && !hidden(voice::MEMORY_READ_TOOL_NAME) {
            let s = voice::memory_read_tool_schema();
            out.entry(s.name.clone()).or_insert(s);
        }
        if self.memory_writes_enabled && !hidden(voice::PROPOSE_MEMORY_TOOL_NAME) {
            let s = voice::propose_memory_tool_schema();
            out.entry(s.name.clone()).or_insert(s);
        }

        out.into_values().collect()
    }

    pub fn render_system_knowledge(&self) -> String {
        let mut entries: Vec<&KnowledgeEntry> = self.knowledge.values().collect();
        entries.sort_by_key(|e| e.inserted_seq);
        entries
            .into_iter()
            .map(|e| format!("[knowledge:{}]\n{}", e.key, e.content))
            .collect::<Vec<_>>()
            .join("\n\n")
    }

    pub fn render_state_turn(&self) -> String {
        voice::render_state_turn(
            &self.task_state.goal,
            &self.task_state.directives,
            &self.task_state.plan,
            self.task_state.current_step.as_deref(),
            &self.notes.render_items(),
            &self.notices,
            &self.compression_history,
            &self.carried_findings,
        )
    }

    /// Keep the assistant's own text from units about to be archived. Tool results are dropped
    /// with the unit, but what the model concluded from them is usually short and is what it
    /// needs to continue; without it a model that never calls `note` re-fetches everything.
    /// Bounded by `carryover_ratio` of the window, oldest findings evicted first.
    fn carry_findings(&mut self, units: &[TurnUnit]) {
        let budget =
            ((self.config.max_tokens as f64 * self.config.carryover_ratio) as u32).max(100);
        let entry_cap = ((self.config.max_tokens as f64 * self.config.snip_per_msg_ratio) as u32)
            .clamp(50, budget);
        for u in units {
            let text = voice::strip_reasoning_tags(&u.assistant_content);
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            self.carried_findings.push(CarriedFinding {
                text: voice::truncate_to_tokens(text, entry_cap),
                tainted: u.tainted,
            });
        }
        let mut used: u32 = self
            .carried_findings
            .iter()
            .map(|f| count_tokens(&f.text))
            .sum();
        while used > budget && !self.carried_findings.is_empty() {
            used = used.saturating_sub(count_tokens(&self.carried_findings.remove(0).text));
        }
    }

    pub fn render_request(
        &self,
        turn: u32,
        base_tools: &[ToolSchema],
        exposure_baseline: Option<&[String]>,
        governance: &GovernancePipeline,
        allow_tools: bool,
    ) -> PreparedRequest {
        let system_stable = self.system_stable.clone();
        let system_knowledge = self.render_system_knowledge();
        let state_turn = self.render_state_turn();
        let tools = self.exposed_tools(base_tools, exposure_baseline, governance, allow_tools);

        let mut turns = Vec::new();
        let mut turn_unit_hashes = Vec::with_capacity(self.turns.len());
        for unit in &self.turns {
            turns.extend(unit.to_messages());
            turn_unit_hashes.push(unit.fingerprint());
        }

        let estimated_tokens =
            self.estimate_total_tokens(&system_stable, &system_knowledge, &state_turn, &tools);
        let kernel_text_tokens = count_tokens(&state_turn);

        let fingerprint = PrefixFingerprint {
            system_stable_hash: sha256_hex(system_stable.as_bytes()),
            system_knowledge_hash: sha256_hex(system_knowledge.as_bytes()),
            turn_unit_hashes,
        };

        PreparedRequest {
            turn,
            system_stable,
            system_knowledge,
            turns,
            state_turn,
            state_attachments: self.task_state.goal_attachments.clone(),
            tools,
            fingerprint,
            estimated_tokens,
            kernel_text_tokens,
            allow_tools,
        }
    }

    fn estimate_total_tokens(
        &self,
        system_stable: &str,
        system_knowledge: &str,
        state_turn: &str,
        tools: &[ToolSchema],
    ) -> u32 {
        let mut total = count_tokens(system_stable)
            .saturating_add(count_tokens(system_knowledge))
            .saturating_add(count_tokens(state_turn))
            .saturating_add(attachments_tokens(&self.task_state.goal_attachments))
            .saturating_add(self.prompt_budget.reserved_tokens());
        for t in tools {
            total = total
                .saturating_add(count_tokens(&t.name))
                .saturating_add(count_tokens(&t.description))
                .saturating_add(count_tokens(&t.parameters.to_string()));
        }
        for unit in &self.turns {
            total = total.saturating_add(unit.estimate_tokens());
        }
        total
    }

    fn estimate_rendered_tokens(&self, tools: &[ToolSchema]) -> u32 {
        self.estimate_total_tokens(
            &self.system_stable,
            &self.render_system_knowledge(),
            &self.render_state_turn(),
            tools,
        )
    }

    pub fn compact_if_needed(
        &mut self,
        observed_input_tokens: Option<u32>,
        base_tools: &[ToolSchema],
        exposure_baseline: Option<&[String]>,
        governance: &GovernancePipeline,
    ) -> CompactionReport {
        let mut report = CompactionReport::default();
        let tools = self.exposed_tools(base_tools, exposure_baseline, governance, true);

        let initial_est = self.estimate_rendered_tokens(&tools);
        let effective = initial_est.max(observed_input_tokens.unwrap_or(0));
        let rho = effective as f64 / self.config.max_tokens as f64;
        if rho < self.config.micro_threshold {
            return report;
        }

        let target = (self.config.max_tokens as f64 * self.config.target_after_compress) as u32;
        let snip_cap =
            ((self.config.max_tokens as f64 * self.config.snip_per_msg_ratio) as u32).max(50);

        // Tier 1: Micro-compact older tool results outside preserve_recent_units & preserved_tool_results
        if !self.config.delegate_tool_result_clearing && rho >= self.config.micro_threshold {
            let preserve_units = self.config.preserve_recent_units.min(self.turns.len());
            let cutoff_unit_idx = self.turns.len().saturating_sub(preserve_units);
            let mut remaining_preserved_results = self.config.preserved_tool_results;

            for unit in self.turns[..cutoff_unit_idx].iter_mut().rev() {
                if unit.compacted_micro {
                    continue;
                }
                let mut touched = false;
                for res in unit.tool_results.iter_mut().rev() {
                    if remaining_preserved_results > 0 {
                        remaining_preserved_results -= 1;
                        continue;
                    }
                    if self.task_state.preserved_refs.contains(&res.call_id) {
                        continue;
                    }
                    let tok = count_tokens(&res.content);
                    if tok > snip_cap {
                        res.content =
                            voice::micro_excerpt_marker(&res.tool_name, &res.call_id, tok);
                        touched = true;
                    }
                    if !res.attachments.is_empty() {
                        let removed = std::mem::take(&mut res.attachments);
                        res.content
                            .push_str(&voice::attachments_removed_marker(removed.len()));
                        touched = true;
                    }
                }
                if touched {
                    unit.compacted_micro = true;
                }
            }
            let after_micro = self.estimate_rendered_tokens(&tools);
            if after_micro < initial_est {
                report.tier = Some("micro");
                report.tokens_freed = initial_est - after_micro;
            }
        }

        // Recompute pressure after micro-compaction
        let after_micro_est = self.estimate_rendered_tokens(&tools);
        let effective_after_micro = after_micro_est.max(
            observed_input_tokens
                .unwrap_or(0)
                .saturating_sub(report.tokens_freed),
        );
        let rho2 = effective_after_micro as f64 / self.config.max_tokens as f64;

        // Tier 2/3: Collapse / Auto archival (preserving newest `preserve_recent_units` whole units)
        if !self.config.delegate_compaction && rho2 >= self.config.collapse_threshold {
            let preserve_units = self.config.preserve_recent_units.min(self.turns.len());
            let removable_limit = self.turns.len().saturating_sub(preserve_units);
            let mut removed = Vec::new();

            while removed.len() < removable_limit && self.estimate_rendered_tokens(&tools) > target
            {
                let unit = self.turns.remove(0);
                removed.push(unit);
            }

            if !removed.is_empty() {
                let mut tools_used = BTreeSet::new();
                let mut approx_tokens = 0u32;
                let mut archived_msgs = Vec::new();
                for u in &removed {
                    approx_tokens = approx_tokens.saturating_add(u.estimate_tokens());
                    for c in &u.tool_calls {
                        tools_used.insert(c.name.clone());
                    }
                    archived_msgs.extend(u.to_messages());
                }
                let tool_vec: Vec<String> = tools_used.into_iter().collect();
                let summary_line =
                    voice::compression_summary_line(removed.len(), approx_tokens, &tool_vec);
                self.compression_history.push(summary_line.clone());
                self.carry_findings(&removed);
                self.push_notice(voice::compaction_notice(
                    self.notes.is_enabled(),
                    self.tainted,
                ));

                report.tier = Some(if rho2 >= self.config.auto_threshold {
                    "auto"
                } else {
                    "collapse"
                });
                report.tokens_freed = report.tokens_freed.saturating_add(approx_tokens);
                report.archive_batch = Some(ArchiveBatch {
                    archived_units: removed.len(),
                    approx_tokens,
                    summary_line,
                    messages: archived_msgs,
                });
            }

            if let Some(alert) = self.apply_boundary_sweeps() {
                report.knowledge_budget_exceeded = Some(alert);
            }
        }

        // Tier 4: Renewal safety net (never delegated)
        let rho3 = self.estimate_rendered_tokens(&tools) as f64 / self.config.max_tokens as f64;
        if rho3 >= self.config.renewal_threshold && self.turns.len() > 1 {
            let carryover_budget =
                ((self.config.max_tokens as f64 * self.config.carryover_ratio) as u32).max(100);
            let mut kept = Vec::new();
            let mut kept_tokens = 0u32;
            while let Some(unit) = self.turns.pop() {
                let ut = unit.estimate_tokens();
                if kept.is_empty() || kept_tokens.saturating_add(ut) <= carryover_budget {
                    kept_tokens = kept_tokens.saturating_add(ut);
                    kept.push(unit);
                } else {
                    self.turns.push(unit);
                    break;
                }
            }
            kept.reverse();
            let dropped = std::mem::replace(&mut self.turns, kept);
            if !dropped.is_empty() {
                let mut approx_tokens = 0u32;
                let mut tools_used = BTreeSet::new();
                let mut archived_msgs = Vec::new();
                for u in &dropped {
                    approx_tokens = approx_tokens.saturating_add(u.estimate_tokens());
                    for c in &u.tool_calls {
                        tools_used.insert(c.name.clone());
                    }
                    archived_msgs.extend(u.to_messages());
                }
                let tool_vec: Vec<String> = tools_used.into_iter().collect();
                let summary_line =
                    voice::compression_summary_line(dropped.len(), approx_tokens, &tool_vec);
                self.compression_history.push(summary_line.clone());
                self.carry_findings(&dropped);
                self.push_notice(voice::compaction_notice(
                    self.notes.is_enabled(),
                    self.tainted,
                ));
                report.tier = Some("renewal");
                report.tokens_freed = report.tokens_freed.saturating_add(approx_tokens);
                report.archive_batch = Some(ArchiveBatch {
                    archived_units: dropped.len(),
                    approx_tokens,
                    summary_line,
                    messages: archived_msgs,
                });
            }
            if let Some(alert) = self.apply_boundary_sweeps() {
                report.knowledge_budget_exceeded = Some(alert);
            }
        }

        report
    }
}
