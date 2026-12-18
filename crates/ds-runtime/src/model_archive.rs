//! Opt-in, append-only archive of observed decisions. A checkpoint is short
//! lived and grants recovery rights. This archive survives completion and
//! its verified events are for inspection only.
use crate::RuntimeError;
use crate::model::Decision;
use crate::subagent::{Status, digest};
use ds_kernel::{
    BudgetUsage, GovernancePolicy, ResourceOpResult, RunKernel, SuspensionKind,
    SuspensionResolution, ToolResultEnvelope, TurnMessage,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// A replacement host must not silently drop an audit obligation pinned
/// by a checkpoint or suspension. Older snapshots lack this marker.
pub fn check_archive(metadata: Option<&Value>, enabled: bool) -> Result<(), RuntimeError> {
    match metadata.and_then(|m| m.get("decision_archive")) {
        None | Some(Value::Bool(false)) => Ok(()),
        Some(Value::Bool(true)) if enabled => Ok(()),
        _ => Err(RuntimeError::InvalidInput(
            "decision_archive_required".into(),
        )),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct DecisionEvent {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub kind: String,
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub version: u8,
    pub seq: usize,
    pub key: String,
    pub previous_digest: Option<String>,
    pub digest: String,
    pub event: DecisionEvent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct DecisionTrace {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub count: usize,
    pub digest: String,
    pub terminal: bool,
    pub events: Vec<Entry>,
}

fn invalid() -> RuntimeError {
    RuntimeError::InvalidInput("decision_event_invalid".into())
}

fn corrupt() -> RuntimeError {
    RuntimeError::InvalidInput("decision_trace_mismatch".into())
}

fn nonempty(s: &str) -> Result<&str, RuntimeError> {
    if s.trim().is_empty() || s.contains('\0') {
        Err(invalid())
    } else {
        Ok(s)
    }
}

fn text(value: &Value) -> Result<&str, RuntimeError> {
    nonempty(value.as_str().ok_or_else(invalid)?)
}

fn parse<'a, T: Deserialize<'a>>(value: &'a Value) -> Result<T, RuntimeError> {
    T::deserialize(value).map_err(|_| invalid())
}

impl DecisionEvent {
    /// Model and tool effects share the kernel's effect ID namespace. No
    /// caller-supplied deduplication key can override an event's identity.
    pub fn key(&self) -> Result<String, RuntimeError> {
        nonempty(&self.tenant_id)?;
        nonempty(&self.agent_id)?;
        nonempty(&self.run_id)?;
        let d = &self.data;
        let (kind, id) = match self.kind.as_str() {
            "model" => ("effect", text(&d["receipt"]["scope"]["effect_id"])?),
            "tool_results" | "resource_result" => ("effect", text(&d["effect_id"])?),
            "approval" | "tool_resolution" => ("suspension", text(&d["suspension_id"])?),
            "child_admitted" | "child_settled" => (self.kind.as_str(), text(&d["child_run_id"])?),
            "mandate" | "terminal" => (self.kind.as_str(), ""),
            _ => return Err(invalid()),
        };
        Ok(digest(json!(["decision-key-v1", kind, id])))
    }

    fn normalize(&mut self) -> Result<(), RuntimeError> {
        // Use kernel defaults for optional fields across native hosts.
        // A retry can include an explicit null where the first SDK omitted it.
        if self.kind == "model" {
            let d: Decision = parse(&self.data)?;
            self.data["request"] = json!(d.request);
            self.data["receipt"] = json!(d.receipt);
        }
        if matches!(self.kind.as_str(), "approval" | "tool_resolution") {
            self.data["kind"] = json!(parse::<SuspensionKind>(&self.data["kind"])?);
            self.data["resolution"] =
                json!(parse::<SuspensionResolution>(&self.data["resolution"])?);
        }
        // Replaying after an acknowledgement loss can take an arbitrary
        // amount of wall time. Keep all billed counts and the original start.
        if self.kind == "terminal" {
            let mut usage: BudgetUsage = parse(&self.data["usage"])?;
            usage.elapsed_ms = 0;
            self.data["usage"] = json!(usage);
        }
        if self.kind == "tool_results" {
            if self.data.get("type").is_some_and(|t| t != "tool_results") {
                return Err(invalid());
            }
            self.data["type"] = json!("tool_results");
            self.data["results"] = json!(parse::<Vec<ToolResultEnvelope>>(&self.data["results"])?);
        }
        if self.kind == "resource_result" {
            self.data["result"] = json!(parse::<ResourceOpResult>(&self.data["result"])?);
        }
        Ok(())
    }
}

impl Entry {
    fn checksum(&self) -> String {
        digest(json!([
            "decision-event-v1",
            self.seq,
            self.key,
            self.previous_digest,
            self.event
        ]))
    }

    fn validate(&self, tenant: &str, agent: &str, run: &str) -> Result<(), RuntimeError> {
        let e = &self.event;
        if self.version != 1
            || self.seq == 0
            || e.tenant_id != tenant
            || e.agent_id != agent
            || e.run_id != run
            || self.key != e.key()?
            || self.digest != self.checksum()
        {
            return Err(corrupt());
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Call {
    signature: String,
    tool: String,
    pending_result: Option<String>,
    pending_approval: bool,
    approved: bool,
}

/// Minimal projection needed by the next append. Never contains model text or
/// tool arguments. Rebuilt independently during replay.
#[derive(Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct State {
    turn: u32,
    model_digest: Option<String>,
    final_answer: Option<String>,
    last_content: Option<String>,
    tokens: [u64; 4],
    kernel_text_tokens: u64,
    issued: BTreeSet<String>,
    calls: BTreeMap<String, Call>,
    delegated: BTreeSet<String>,
    children: BTreeMap<String, String>,
    terminal: bool,
}

impl State {
    fn model(&mut self, event: &DecisionEvent) -> Result<(), RuntimeError> {
        let d: Decision = parse(&event.data)?;
        let s = &d.receipt.scope;
        if s.tenant_id != event.tenant_id
            || self.final_answer.is_some()
            || s.agent_id != event.agent_id
            || s.run_id != event.run_id
            || self.turn.checked_add(1) != Some(d.receipt.turn)
            || self
                .calls
                .values()
                .any(|c| c.pending_approval || c.pending_result.is_some() || c.approved)
        {
            return Err(invalid());
        }
        let mut answer = d
            .receipt
            .replay(s, &d.request, self.model_digest.as_deref())?;
        if self.turn == 0 {
            for msg in &d.request.turns {
                if let TurnMessage::Assistant { tool_calls, .. } = msg {
                    self.issued.extend(tool_calls.iter().map(|c| c.id.clone()));
                }
            }
        }
        self.turn = d.receipt.turn;
        self.model_digest = Some(d.receipt.digest);
        self.kernel_text_tokens = self
            .kernel_text_tokens
            .saturating_add(u64::from(d.request.kernel_text_tokens));
        self.last_content = Some(digest(json!(answer.content)));
        if answer.tool_calls.is_empty() {
            self.final_answer.clone_from(&self.last_content);
        }
        if let Some(u) = answer.usage {
            for (sum, n) in self.tokens.iter_mut().zip([
                u.input_tokens,
                u.output_tokens,
                u.cache_read_tokens,
                u.cache_write_tokens,
            ]) {
                *sum = sum.saturating_add(u64::from(n));
            }
        }
        // The kernel can handle some calls internally. Only this turn's
        // proposals are eligible for new worker results and approvals.
        self.calls.clear();
        RunKernel::issue_call_ids(&mut self.issued, self.turn, &mut answer);
        for c in answer.tool_calls {
            self.calls.insert(
                c.id,
                Call {
                    signature: digest(json!([c.name, c.arguments])),
                    tool: c.name,
                    pending_result: None,
                    pending_approval: false,
                    approved: false,
                },
            );
        }
        Ok(())
    }

    fn tool_results(&mut self, d: &Value) -> Result<(), RuntimeError> {
        let results: Vec<ToolResultEnvelope> = parse(&d["results"])?;
        if results.is_empty() || d["type"] != "tool_results" {
            return Err(invalid());
        }
        for result in results {
            self.envelope(result)?;
        }
        Ok(())
    }

    fn envelope(&mut self, result: ToolResultEnvelope) -> Result<(), RuntimeError> {
        let id = result.call_id();
        let call = self.calls.get_mut(id).ok_or_else(invalid)?;
        if call.pending_approval || call.pending_result.is_some() {
            return Err(invalid());
        }
        match &result {
            ToolResultEnvelope::DeferRequested { .. } => {
                call.pending_approval = true;
                call.approved = false;
            }
            ToolResultEnvelope::AsyncPending {
                call_id,
                external_job_id,
                summary,
            } => {
                call.pending_result = Some(digest(json!(SuspensionKind::ExternalTool {
                    call_id: call_id.clone(),
                    tool_name: call.tool.clone(),
                    external_job_id: external_job_id.clone(),
                    summary: summary.clone(),
                })));
            }
            ToolResultEnvelope::ChildRunsPending {
                call_id,
                child_run_ids,
                wait_mode,
                metadata,
            } => {
                call.pending_result = Some(digest(json!(SuspensionKind::ChildRuns {
                    call_id: call_id.clone(),
                    child_run_ids: child_run_ids.clone(),
                    wait_mode: *wait_mode,
                    metadata: metadata.clone(),
                })));
            }
            _ => {
                self.calls.remove(id);
            }
        }
        Ok(())
    }

    fn resolve_tool(&mut self, d: &Value) -> Result<(), RuntimeError> {
        let kind: SuspensionKind = parse(&d["kind"])?;
        let id = match &kind {
            SuspensionKind::ExternalTool { call_id, .. }
            | SuspensionKind::ChildRuns { call_id, .. } => call_id,
            _ => return Err(invalid()),
        };
        if self.calls.get_mut(id).and_then(|c| c.pending_result.take()) != Some(digest(json!(kind)))
        {
            return Err(invalid());
        }
        match (&kind, parse(&d["resolution"])?) {
            (
                SuspensionKind::ExternalTool { .. },
                SuspensionResolution::ExternalToolResult { result },
            ) if result.call_id() == id => self.envelope(result),
            (
                SuspensionKind::ChildRuns { .. },
                SuspensionResolution::ChildRunsResult { call_id, .. },
            ) if &call_id == id => {
                self.calls.remove(id);
                Ok(())
            }
            (_, SuspensionResolution::TimedOut { .. }) => {
                self.calls.remove(id);
                Ok(())
            }
            _ => Err(invalid()),
        }
    }

    fn approval(&mut self, d: &Value) -> Result<(), RuntimeError> {
        let SuspensionKind::Approval { requests } = parse(&d["kind"])? else {
            return Err(invalid());
        };
        if requests.is_empty() {
            return Err(invalid());
        }
        let mut reviewed = BTreeSet::new();
        for req in &requests {
            let c = self.calls.get(&req.call_id).ok_or_else(invalid)?;
            if c.approved
                || c.pending_result.is_some()
                || !reviewed.insert(req.call_id.clone())
                || c.signature != digest(json!([req.tool_name, req.arguments_json]))
            {
                return Err(invalid());
            }
        }
        match parse(&d["resolution"])? {
            SuspensionResolution::TimedOut { .. } => {
                self.calls.retain(|_, c| c.pending_result.is_some())
            }
            SuspensionResolution::Approval {
                decisions,
                abort_turn_on_deny,
            } => {
                let mut approved = BTreeSet::new();
                for dec in decisions {
                    if !reviewed.remove(&dec.call_id) {
                        return Err(invalid());
                    }
                    if dec.approved {
                        approved.insert(dec.call_id);
                    }
                }
                // The kernel denies any requested call omitted by the responder.
                if abort_turn_on_deny && approved.len() < requests.len() {
                    self.calls
                        .retain(|id, c| approved.contains(id) || c.pending_result.is_some());
                }
                for req in requests {
                    if approved.contains(&req.call_id) {
                        let c = self.calls.get_mut(&req.call_id).ok_or_else(invalid)?;
                        c.approved = true;
                        c.pending_approval = false;
                    } else {
                        self.calls.remove(&req.call_id);
                    }
                }
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }

    fn apply(&mut self, event: &DecisionEvent) -> Result<(), RuntimeError> {
        if self.terminal {
            return Err(RuntimeError::RevisionConflict(
                "decision_trace_closed".into(),
            ));
        }
        let d = &event.data;
        match event.kind.as_str() {
            "model" => self.model(event)?,
            "tool_results" => self.tool_results(d)?,
            "resource_result" => {
                let result: ResourceOpResult = parse(&d["result"])?;
                let call = self.calls.remove(result.call_id()).ok_or_else(invalid)?;
                if d["type"] != "resource_result"
                    || call.pending_approval
                    || call.pending_result.is_some()
                {
                    return Err(invalid());
                }
            }
            "tool_resolution" => self.resolve_tool(d)?,
            "approval" => self.approval(d)?,
            "mandate" => {
                text(&d["mandate_id"])?;
                let hash = text(&d["terms_digest"])?;
                if self.turn != 0
                    || d["version"].as_u64().unwrap_or(0) == 0
                    || hash.len() != 64
                    || !hash.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(invalid());
                }
                parse::<GovernancePolicy>(&d["governance"])?;
            }
            "child_admitted" => {
                let child = text(&d["child_run_id"])?;
                let parent_call = text(&d["parent_call_id"])?;
                let agent = text(&d["agent_id"])?;
                if child == event.run_id
                    || !self.issued.contains(parent_call)
                    || !self.delegated.insert(parent_call.into())
                    || (!d["token_grant"].is_null() && d["token_grant"].as_u64().unwrap_or(0) == 0)
                    || self.children.insert(child.into(), agent.into()).is_some()
                {
                    return Err(invalid());
                }
            }
            "child_settled" => {
                let child = text(&d["child_run_id"])?;
                let agent = text(&d["agent_id"])?;
                if self.children.remove(child).as_deref() != Some(agent)
                    || parse::<Status>(&d["status"])? == Status::Suspended
                    || !d["output"].is_string()
                    || !d["tokens_used"].is_u64()
                {
                    return Err(invalid());
                }
            }
            "terminal" => {
                let usage: BudgetUsage = parse(&d["usage"])?;
                let status = parse::<Status>(&d["status"])?;
                if status == Status::Suspended
                    || !d["output"].is_string()
                    || usage.elapsed_ms != 0
                    || usage.turns_used < self.turn
                    || usage.total_tokens != usage.input_tokens.saturating_add(usage.output_tokens)
                {
                    return Err(invalid());
                }
                if status != Status::Cancelled
                    && (usage.turns_used != self.turn
                        || usage.kernel_text_tokens != self.kernel_text_tokens
                        || self.tokens
                            != [
                                usage.input_tokens,
                                usage.output_tokens,
                                usage.cache_read_tokens,
                                usage.cache_write_tokens,
                            ])
                {
                    return Err(invalid());
                }
                let output = Some(digest(d["output"].clone()));
                if (status == Status::Completed
                    && (self.final_answer != output || !self.children.is_empty()))
                    || (status == Status::Failed && self.last_content != output)
                {
                    return Err(invalid());
                }
                self.terminal = true;
            }
            _ => return Err(invalid()),
        }
        Ok(())
    }
}

impl DecisionTrace {
    fn verify(&self, tenant_id: &str, agent_id: &str, run_id: &str) -> Result<State, RuntimeError> {
        if self.tenant_id != tenant_id
            || self.agent_id != agent_id
            || self.run_id != run_id
            || self.count == 0
            || self.count != self.events.len()
        {
            return Err(corrupt());
        }
        let mut state = State::default();
        let mut previous = None;
        let mut seen = BTreeSet::new();
        for (i, row) in self.events.iter().enumerate() {
            row.validate(tenant_id, agent_id, run_id)?;
            if row.seq != i + 1
                || row.previous_digest.as_deref() != previous
                || !seen.insert(&row.key)
            {
                return Err(corrupt());
            }
            state.apply(&row.event)?;
            previous = Some(row.digest.as_str());
        }
        if previous != Some(self.digest.as_str()) || state.terminal != self.terminal {
            return Err(corrupt());
        }
        Ok(state)
    }

    pub fn replay(
        &self,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Vec<DecisionEvent>, RuntimeError> {
        self.verify(tenant_id, agent_id, run_id)?;
        Ok(self.events.iter().map(|e| e.event.clone()).collect())
    }
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Link {
    pub seq: usize,
    pub digest: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Head {
    tail: Link,
    state: State,
    checksum: String,
}

impl Head {
    fn checksum(&self, tenant: &str, agent: &str, run: &str) -> String {
        digest(json!([
            "decision-head-v1",
            tenant,
            agent,
            run,
            self.tail,
            self.state
        ]))
    }
}

/// Index columns must match the contents of the encoded payload.
#[derive(Debug, Deserialize)]
pub struct Row {
    pub seq: usize,
    pub digest: String,
    pub key: String,
    pub entry: Entry,
}

impl Row {
    fn checked(self) -> Result<Entry, RuntimeError> {
        if self.seq != self.entry.seq
            || self.digest != self.entry.digest
            || self.key != self.entry.key
        {
            return Err(corrupt());
        }
        Ok(self.entry)
    }
}

#[derive(Debug, Deserialize)]
pub struct Append {
    pub head: Option<Head>,
    pub tail: Option<Link>,
    pub existing: Option<Row>,
    pub event: DecisionEvent,
}

#[derive(Debug, Serialize)]
pub struct Write {
    pub head: Head,
    pub entry: Entry,
}

impl Append {
    /// A missing write acknowledges an identical entry even after completion.
    /// Stores serialize this decision and both writes under one scope lock.
    pub fn plan(mut self) -> Result<Option<Write>, RuntimeError> {
        let key = self.event.key()?;
        self.event.normalize()?;
        let e = &self.event;
        let (count, previous_digest, mut state) = match self.head {
            None if self.tail.is_none() => (0, None, State::default()),
            Some(h)
                if self.tail.as_ref() == Some(&h.tail)
                    && h.checksum == h.checksum(&e.tenant_id, &e.agent_id, &e.run_id) =>
            {
                (h.tail.seq, Some(h.tail.digest), h.state)
            }
            _ => return Err(corrupt()),
        };
        if let Some(row) = self.existing {
            let old = row.checked()?;
            old.validate(&e.tenant_id, &e.agent_id, &e.run_id)?;
            if old.seq > count || old.key != key {
                return Err(corrupt());
            }
            if digest(json!(old.event)) != digest(json!(e)) {
                return Err(RuntimeError::RevisionConflict(
                    "decision_event_conflict".into(),
                ));
            }
            return Ok(None);
        }
        state.apply(e)?;
        let mut entry = Entry {
            version: 1,
            seq: count.checked_add(1).ok_or_else(corrupt)?,
            key,
            previous_digest,
            digest: String::new(),
            event: self.event,
        };
        entry.digest = entry.checksum();
        let e = &entry.event;
        let mut head = Head {
            tail: Link {
                seq: entry.seq,
                digest: entry.digest.clone(),
            },
            state,
            checksum: String::new(),
        };
        head.checksum = head.checksum(&e.tenant_id, &e.agent_id, &e.run_id);
        Ok(Some(Write { head, entry }))
    }
}

#[derive(Debug, Deserialize)]
pub struct Read {
    pub tenant_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub head: Option<Head>,
    pub rows: Vec<Row>,
}

impl Read {
    pub fn verify(self) -> Result<Option<DecisionTrace>, RuntimeError> {
        let Some(head) = self.head else {
            return if self.rows.is_empty() {
                Ok(None)
            } else {
                Err(corrupt())
            };
        };
        if head.checksum != head.checksum(&self.tenant_id, &self.agent_id, &self.run_id) {
            return Err(corrupt());
        }
        let trace = DecisionTrace {
            tenant_id: self.tenant_id,
            agent_id: self.agent_id,
            run_id: self.run_id,
            count: head.tail.seq,
            digest: head.tail.digest,
            terminal: head.state.terminal,
            events: self
                .rows
                .into_iter()
                .map(Row::checked)
                .collect::<Result<_, _>>()?,
        };
        if trace.verify(&trace.tenant_id, &trace.agent_id, &trace.run_id)? != head.state {
            return Err(corrupt());
        }
        Ok(Some(trace))
    }
}
