use std::collections::{BTreeMap, BTreeSet};

use crate::abi::{
    ApprovalDecision, ApprovalRequestItem, AuthorizedToolCall, BudgetUsage, CancelReason,
    EffectEnvelope, EffectId, HostControlCommand, KERNEL_SNAPSHOT_SCHEMA_VERSION, KernelEffect,
    KernelFault, KernelInput, KernelObservation, KernelSnapshot, PendingEffectKind,
    ProviderTurnResult, ResourceOpRequest, ResourceOpResult, RunConfig, RunPhase, RunTerminal,
    StepOutput, StoredToolResult, SuspensionId, SuspensionKind, SuspensionResolution,
    SuspensionSpec, TerminationReason, ToolCall, ToolResultEnvelope, TurnSettlementSnapshot,
    compiled_tokenizer_id,
};
use crate::context::{Authority, ContextManager, TaskUpdateInput, validate_context_config};
use crate::governance::{
    GovernancePipeline, GovernanceVerdict, RepeatFuseOutcome, RepeatFuseState,
};
use crate::taint::TaintLatch;
use crate::voice;

impl TurnSettlementSnapshot {
    /// The host must check the same calls that restore will dispatch, before
    /// consuming an approval or a parked lease. Never let a later duplicate
    /// silently replace the call whose arguments were reviewed.
    pub fn validate_calls(&self) -> Result<(), KernelFault> {
        let mut calls = BTreeMap::new();
        for call in &self.assistant_turn.tool_calls {
            if call.id.trim().is_empty() || calls.insert(call.id.as_str(), call).is_some() {
                return Err(KernelFault::CorruptSnapshot(
                    "blank or duplicate tool call id".into(),
                ));
            }
        }
        if self
            .assistant_turn
            .tool_calls
            .iter()
            .map(|c| &c.id)
            .ne(&self.ordered_call_ids)
        {
            return Err(KernelFault::CorruptSnapshot(
                "inconsistent tool call order".into(),
            ));
        }
        // Removing each item also checks that the parked siblings and the
        // calls requiring approval are distinct, even if their bodies match.
        for call in &self.parked_calls {
            if calls.remove(call.id.as_str()) != Some(call) || self.settled.contains_key(&call.id) {
                return Err(KernelFault::CorruptSnapshot(
                    "invalid parked tool call".into(),
                ));
            }
        }
        let active = match self.active_suspension.as_ref().map(|s| &s.kind) {
            Some(SuspensionKind::Approval { requests }) => requests.as_slice(),
            _ => &[],
        };
        for req in self.parked_approvals.iter().chain(active) {
            if self.settled.contains_key(&req.call_id)
                || calls.remove(req.call_id.as_str()).is_none_or(|call| {
                    call.name != req.tool_name || call.arguments != req.arguments_json
                })
            {
                return Err(KernelFault::CorruptSnapshot(
                    "approval does not match the pending tool arguments".into(),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct TurnSettlement {
    assistant_turn: ProviderTurnResult,
    ordered_call_ids: Vec<String>,
    call_map: BTreeMap<String, ToolCall>,
    settled: BTreeMap<String, StoredToolResult>,
    pending_effects: BTreeMap<EffectId, PendingEffectKind>,
    parked_calls: Vec<ToolCall>,
    parked_risk_checked: BTreeSet<String>,
    parked_approvals: Vec<ApprovalRequestItem>,
    queued_suspensions: Vec<SuspensionKind>,
    active_suspension: Option<SuspensionSpec>,
}

impl TurnSettlement {
    fn from_turn(turn: ProviderTurnResult) -> Self {
        let mut ordered_call_ids = Vec::with_capacity(turn.tool_calls.len());
        let mut call_map = BTreeMap::new();
        for c in &turn.tool_calls {
            ordered_call_ids.push(c.id.clone());
            call_map.insert(c.id.clone(), c.clone());
        }
        Self {
            assistant_turn: turn,
            ordered_call_ids,
            call_map,
            settled: BTreeMap::new(),
            pending_effects: BTreeMap::new(),
            parked_calls: Vec::new(),
            parked_risk_checked: BTreeSet::new(),
            parked_approvals: Vec::new(),
            queued_suspensions: Vec::new(),
            active_suspension: None,
        }
    }

    fn to_snapshot(&self) -> TurnSettlementSnapshot {
        let call_names = self
            .call_map
            .iter()
            .map(|(k, v)| (k.clone(), v.name.clone()))
            .collect();
        TurnSettlementSnapshot {
            assistant_turn: self.assistant_turn.clone(),
            ordered_call_ids: self.ordered_call_ids.clone(),
            call_names,
            settled: self.settled.clone(),
            pending_effects: self.pending_effects.clone(),
            parked_calls: self.parked_calls.clone(),
            parked_risk_checked: self.parked_risk_checked.clone(),
            parked_approvals: self.parked_approvals.clone(),
            queued_suspensions: self.queued_suspensions.clone(),
            active_suspension: self.active_suspension.clone(),
        }
    }

    fn from_snapshot(snap: TurnSettlementSnapshot) -> Self {
        let mut call_map = BTreeMap::new();
        for c in &snap.assistant_turn.tool_calls {
            call_map.insert(c.id.clone(), c.clone());
        }
        Self {
            assistant_turn: snap.assistant_turn,
            ordered_call_ids: snap.ordered_call_ids,
            call_map,
            settled: snap.settled,
            pending_effects: snap.pending_effects,
            parked_calls: snap.parked_calls,
            parked_risk_checked: snap.parked_risk_checked,
            parked_approvals: snap.parked_approvals,
            queued_suspensions: snap.queued_suspensions,
            active_suspension: snap.active_suspension,
        }
    }

    fn all_settled(&self) -> bool {
        self.pending_effects.is_empty()
            && self.active_suspension.is_none()
            && self.parked_approvals.is_empty()
            && self.queued_suspensions.is_empty()
            && self
                .ordered_call_ids
                .iter()
                .all(|id| self.settled.contains_key(id))
    }

    fn ordered_results(&self) -> Vec<StoredToolResult> {
        self.ordered_call_ids
            .iter()
            .filter_map(|id| self.settled.get(id).cloned())
            .collect()
    }
}

pub struct RunKernel {
    config: RunConfig,
    phase: RunPhase,
    turn: u32,
    next_effect_seq: u64,
    next_suspension_seq: u64,
    last_now_ms: u64,
    last_observed_input_tokens: Option<u32>,
    ctx: ContextManager,
    governance: GovernancePipeline,
    repeat_fuse: RepeatFuseState,
    budget_used: BudgetUsage,
    pending_provider_effect: Option<EffectId>,
    pending_provider_notices: Option<Vec<String>>,
    settlement_state_turn: Option<String>,
    replay_provider: bool,
    turn_settlement: Option<TurnSettlement>,
    final_report_turn: bool,
    terminal: Option<RunTerminal>,
    pending_observations: Vec<KernelObservation>,
    /// Ids of every tool call admitted in this run, seeded history included. The effect
    /// journal keys tool effects by call id, so two calls sharing an id would share one effect.
    issued_call_ids: BTreeSet<String>,
}

impl RunKernel {
    pub fn start(mut config: RunConfig, now_ms: u64) -> Result<(Self, StepOutput), KernelFault> {
        if config.run_id.trim().is_empty() {
            return Err(KernelFault::InvalidConfig(
                "run_id must not be empty".into(),
            ));
        }
        if config.budget.max_turns == 0 {
            return Err(KernelFault::InvalidConfig(
                "budget.max_turns must be > 0".into(),
            ));
        }
        if config.budget.max_tokens == Some(0) {
            return Err(KernelFault::InvalidConfig(
                "budget.max_tokens must be > 0 when set".into(),
            ));
        }
        if config.budget.max_wall_clock_ms == Some(0) {
            return Err(KernelFault::InvalidConfig(
                "budget.max_wall_clock_ms must be > 0 when set".into(),
            ));
        }
        if config.approval_timeout_ms == Some(0) {
            return Err(KernelFault::InvalidConfig(
                "approval_timeout_ms must be > 0 when set".into(),
            ));
        }
        validate_context_config(&config.context)?;
        for a in &config.goal_attachments {
            a.validate()
                .map_err(|e| KernelFault::InvalidConfig(format!("goal_attachments: {e}")))?;
        }

        let mut ctx = ContextManager::new(
            config.context.clone(),
            config.prompt_budget,
            config.system_prompt.clone(),
            config.goal.clone(),
            config.directives.clone(),
            config.initial_knowledge.clone(),
            config.memory_index.clone(),
            config.memory_writes_enabled,
            config.skills.clone(),
        );
        ctx.set_goal_attachments(config.goal_attachments.clone());
        if config.offload_results && !config.tools.is_empty() {
            ctx.offer_read_result();
        }
        let issued_call_ids: BTreeSet<String> = config
            .history
            .iter()
            .flat_map(|m| match m {
                crate::abi::TurnMessage::Assistant { tool_calls, .. } => {
                    tool_calls.iter().map(|c| c.id.clone()).collect()
                }
                _ => Vec::new(),
            })
            .collect();
        // Seeded history lives on in the context's turn units; drop it from the config so a
        // snapshot does not carry it twice.
        ctx.seed_history(std::mem::take(&mut config.history))
            .map_err(KernelFault::InvalidConfig)?;
        let governance = GovernancePipeline::from_policy(&config.governance);
        let repeat_fuse = RepeatFuseState::new(config.repeat_fuse);
        let budget_used = BudgetUsage {
            started_at_ms: now_ms,
            ..Default::default()
        };

        let mut kernel = Self {
            config,
            phase: RunPhase::Running,
            turn: 0,
            next_effect_seq: 1,
            next_suspension_seq: 1,
            last_now_ms: now_ms,
            last_observed_input_tokens: None,
            ctx,
            governance,
            repeat_fuse,
            budget_used,
            pending_provider_effect: None,
            pending_provider_notices: None,
            settlement_state_turn: None,
            replay_provider: false,
            turn_settlement: None,
            final_report_turn: false,
            terminal: None,
            pending_observations: Vec::new(),
            issued_call_ids,
        };

        let mut observations = vec![KernelObservation::RunStarted {
            run_id: kernel.config.run_id.clone(),
        }];
        let out = kernel.emit_next_provider_call(&mut observations, false);
        Ok((kernel, out))
    }

    pub fn restore(snapshot: KernelSnapshot) -> Result<Self, KernelFault> {
        if snapshot.schema_version != KERNEL_SNAPSHOT_SCHEMA_VERSION {
            return Err(KernelFault::UnsupportedSnapshotVersion {
                found: snapshot.schema_version,
                expected: KERNEL_SNAPSHOT_SCHEMA_VERSION,
            });
        }
        validate_context_config(&snapshot.config.context)?;
        if let Some(turn) = &snapshot.turn_settlement {
            turn.validate_calls()?;
        }

        let mut governance = GovernancePipeline::from_policy(&snapshot.config.governance);
        governance.restore_rate_windows(snapshot.rate_limit_windows);

        let ctx = ContextManager::restore(
            snapshot.config.context.clone(),
            snapshot.config.prompt_budget,
            snapshot.config.memory_writes_enabled,
            !snapshot.config.memory_index.is_empty(),
            snapshot.config.skills.clone(),
            snapshot.context,
        );
        let repeat_fuse =
            RepeatFuseState::restore(snapshot.config.repeat_fuse, snapshot.repeat_fuse);
        let runtime_tok = compiled_tokenizer_id();
        let mut pending_observations = Vec::new();
        if snapshot.tokenizer_id != runtime_tok {
            pending_observations.push(KernelObservation::TokenizerMismatch {
                snapshot_tokenizer: snapshot.tokenizer_id,
                runtime_tokenizer: runtime_tok.to_string(),
            });
        }

        Ok(Self {
            config: snapshot.config,
            phase: snapshot.phase,
            turn: snapshot.turn,
            next_effect_seq: snapshot.next_effect_seq,
            next_suspension_seq: snapshot.next_suspension_seq,
            last_now_ms: snapshot.last_now_ms,
            last_observed_input_tokens: snapshot.last_observed_input_tokens,
            ctx,
            governance,
            repeat_fuse,
            budget_used: snapshot.budget_used,
            pending_provider_effect: snapshot.pending_provider_effect,
            replay_provider: snapshot.pending_provider_notices.is_some(),
            pending_provider_notices: snapshot.pending_provider_notices,
            settlement_state_turn: snapshot.settlement_state_turn,
            turn_settlement: snapshot.turn_settlement.map(TurnSettlement::from_snapshot),
            final_report_turn: snapshot.final_report_turn,
            terminal: snapshot.terminal,
            pending_observations,
            issued_call_ids: snapshot.issued_call_ids,
        })
    }

    /// History suitable for a new, independent run. Never include internal tool exchanges,
    /// provider replay data, or a partial answer from a suspension or failure.
    pub fn conversation_messages(&self) -> Vec<crate::abi::TurnMessage> {
        use crate::abi::TurnMessage;
        let Some(terminal) = self
            .terminal
            .as_ref()
            .filter(|t| t.reason == TerminationReason::Completed)
        else {
            return Vec::new();
        };
        let mut messages = self.ctx.conversation_history();
        messages.push(TurnMessage::User {
            content: self.config.goal.clone(),
            attachments: self.config.goal_attachments.clone(),
        });
        messages.push(TurnMessage::Assistant {
            content: terminal.output.clone(),
            tool_calls: Vec::new(),
            replay_envelope: None,
        });
        messages
    }

    pub fn snapshot(&self) -> KernelSnapshot {
        KernelSnapshot {
            schema_version: KERNEL_SNAPSHOT_SCHEMA_VERSION,
            run_id: self.config.run_id.clone(),
            phase: self.phase,
            turn: self.turn,
            next_effect_seq: self.next_effect_seq,
            next_suspension_seq: self.next_suspension_seq,
            last_now_ms: self.last_now_ms,
            last_observed_input_tokens: self.last_observed_input_tokens,
            tokenizer_id: compiled_tokenizer_id().to_string(),
            context: self.ctx.snapshot(),
            turn_settlement: self
                .turn_settlement
                .as_ref()
                .map(TurnSettlement::to_snapshot),
            budget_used: self.budget_used,
            repeat_fuse: self.repeat_fuse.snapshot(),
            rate_limit_windows: self.governance.snapshot_rate_windows(),
            pending_provider_effect: self.pending_provider_effect.clone(),
            pending_provider_notices: self.pending_provider_notices.clone(),
            settlement_state_turn: self
                .turn_settlement
                .as_ref()
                .and(self.settlement_state_turn.clone()),
            final_report_turn: self.final_report_turn,
            terminal: self.terminal.clone(),
            config: self.config.clone(),
            issued_call_ids: self.issued_call_ids.clone(),
        }
    }

    pub fn phase(&self) -> RunPhase {
        self.phase
    }

    pub fn turn(&self) -> u32 {
        self.turn
    }

    /// Whether untrusted content entered the run, including reports since the last step.
    pub fn tainted(&self) -> bool {
        self.ctx.taint().is_set()
    }

    /// Report that untrusted content entered the run. Allowed at any time, also while effects are
    /// running. The next step reports it as [`KernelObservation::RunTainted`].
    pub fn mark_tainted(&self) {
        self.ctx.taint().mark();
    }

    /// Let host code that outlives or runs beside this kernel report taint through `latch`.
    pub fn share_taint(&mut self, latch: TaintLatch) {
        self.ctx.share_taint(latch);
    }

    fn record_taint(&mut self) {
        if self.ctx.record_taint() {
            self.pending_observations
                .push(KernelObservation::RunTainted {
                    turn: self.turn,
                    source: None,
                });
        }
    }

    /// Re-issues the effects a restored kernel is still waiting on, under their original
    /// effect ids and call ids.
    ///
    /// A host that snapshots the kernel after an effect is emitted but before it has run (a
    /// checkpoint) calls this after `restore` to finish the interrupted step. Because the
    /// call ids do not change, the host's tool-effect journal recognises calls that already
    /// started. A restored provider checkpoint re-renders the existing turn without
    /// allocating a new effect, charging the prompt again or draining future notices.
    pub fn outstanding_effects(&mut self) -> Result<StepOutput, KernelFault> {
        self.record_taint();
        if self.replay_provider && self.phase == RunPhase::AwaitingHost {
            if let (Some(id), Some(notices)) = (
                &self.pending_provider_effect,
                &self.pending_provider_notices,
            ) {
                let queued = self.ctx.drain_notices();
                for text in notices {
                    self.ctx.push_notice(text.clone());
                }
                let request = self.ctx.render_request(
                    self.turn,
                    &self.config.tools,
                    self.config.exposure_baseline.as_deref(),
                    &self.governance,
                    !self.final_report_turn,
                );
                self.settlement_state_turn = Some(request.state_turn.clone());
                self.ctx.drain_notices();
                for text in queued {
                    self.ctx.push_notice(text);
                }
                return Ok(StepOutput {
                    phase: self.phase,
                    effects: vec![EffectEnvelope {
                        effect_id: id.clone(),
                        effect: KernelEffect::CallProvider(request),
                    }],
                    observations: std::mem::take(&mut self.pending_observations),
                });
            }
        }
        if self.phase != RunPhase::AwaitingHost || self.pending_provider_effect.is_some() {
            let phase = if self.pending_provider_effect.is_some() {
                "awaiting_provider"
            } else {
                self.phase_label()
            };
            return Err(KernelFault::UnexpectedInput {
                input: "outstanding_effects".into(),
                phase: phase.into(),
            });
        }
        let settlement = self.turn_settlement.as_ref().ok_or_else(|| {
            KernelFault::CorruptSnapshot("awaiting host without a turn settlement".into())
        })?;
        let lookup = |call_id: &str| {
            settlement.call_map.get(call_id).ok_or_else(|| {
                KernelFault::CorruptSnapshot(format!("pending call '{call_id}' is not in the turn"))
            })
        };

        let mut pending: Vec<(&EffectId, &PendingEffectKind)> =
            settlement.pending_effects.iter().collect();
        // Effect ids are "eff-<seq>": re-issue in allocation order, not string order.
        pending.sort_by_key(|(id, _)| {
            id.0.rsplit('-')
                .next()
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or(u64::MAX)
        });

        let mut effects = Vec::with_capacity(pending.len());
        for (effect_id, kind) in pending {
            let effect = match kind {
                PendingEffectKind::ResourceOp { call_id } => {
                    let req = self.prepare_resource_op(lookup(call_id)?).map_err(|e| {
                        KernelFault::CorruptSnapshot(format!(
                            "cannot re-issue resource op '{call_id}': {e}"
                        ))
                    })?;
                    KernelEffect::ResourceOp(req)
                }
                PendingEffectKind::ExecuteTools {
                    call_ids,
                    risk_check_call_ids,
                    human_approved_call_ids,
                } => {
                    let calls = call_ids
                        .iter()
                        .map(|id| {
                            Ok(AuthorizedToolCall {
                                call: lookup(id)?.clone(),
                                requires_risk_check: risk_check_call_ids.contains(id),
                                human_approved: human_approved_call_ids.contains(id),
                            })
                        })
                        .collect::<Result<Vec<_>, KernelFault>>()?;
                    KernelEffect::ExecuteTools { calls }
                }
            };
            effects.push(EffectEnvelope {
                effect_id: effect_id.clone(),
                effect,
            });
        }
        if effects.is_empty() {
            return Err(KernelFault::CorruptSnapshot(
                "awaiting host with no pending effects".into(),
            ));
        }
        Ok(StepOutput {
            phase: self.phase,
            effects,
            observations: std::mem::take(&mut self.pending_observations),
        })
    }

    pub fn step(&mut self, input: KernelInput, now_ms: u64) -> Result<StepOutput, KernelFault> {
        if self.phase == RunPhase::Terminal {
            return Err(KernelFault::AlreadyTerminal);
        }
        self.record_taint();
        self.last_now_ms = now_ms;
        self.budget_used.elapsed_ms = now_ms.saturating_sub(self.budget_used.started_at_ms);

        let mut out = match input {
            KernelInput::Cancel { reason } => Ok(self.finish_cancelled(reason)),
            KernelInput::HostControl(cmd) => self.handle_host_control(cmd),
            KernelInput::ProviderTurn { effect_id, turn } => {
                self.handle_provider_turn(effect_id, turn)
            }
            KernelInput::ToolResults { effect_id, results } => {
                self.handle_tool_results(effect_id, results)
            }
            KernelInput::ResourceResult { effect_id, result } => {
                self.handle_resource_result(effect_id, result)
            }
            KernelInput::SuspensionResolved {
                suspension_id,
                resolution,
            } => self.handle_suspension_resolved(suspension_id, resolution),
        }?;
        if !self.pending_observations.is_empty() {
            let mut prefix = std::mem::take(&mut self.pending_observations);
            prefix.extend(out.observations);
            out.observations = prefix;
        }
        Ok(out)
    }

    fn alloc_effect_id(&mut self) -> EffectId {
        let id = EffectId(format!("eff-{}", self.next_effect_seq));
        self.next_effect_seq += 1;
        id
    }

    fn alloc_suspension_id(&mut self) -> SuspensionId {
        let id = SuspensionId(format!(
            "{}-susp-{}",
            self.config.run_id, self.next_suspension_seq
        ));
        self.next_suspension_seq += 1;
        id
    }

    fn phase_label(&self) -> &'static str {
        match self.phase {
            RunPhase::Running => "running",
            RunPhase::AwaitingHost => "awaiting_host",
            RunPhase::Suspended => "suspended",
            RunPhase::Terminal => "terminal",
        }
    }

    fn handle_host_control(&mut self, cmd: HostControlCommand) -> Result<StepOutput, KernelFault> {
        let mut observations = Vec::new();
        match cmd {
            HostControlCommand::UpdateTask {
                plan,
                current_step,
                directives,
                preserved_refs,
            } => {
                let _ = self.ctx.apply_task_update(
                    TaskUpdateInput {
                        plan,
                        current_step,
                        directives,
                        preserved_refs,
                    },
                    Authority::Host,
                );
            }
            HostControlCommand::UpsertKnowledge {
                key,
                content,
                pinned,
            } => {
                self.ctx
                    .append_or_defer_knowledge(key, content, pinned, false);
            }
            HostControlCommand::RemoveKnowledge { key } => {
                self.ctx.remove_knowledge(&key);
            }
            HostControlCommand::DeactivateSkill { name } => {
                self.ctx.deactivate_skill(&name);
            }
            HostControlCommand::InjectNotice { text } => {
                self.ctx.push_notice(text);
            }
            HostControlCommand::MarkTainted { source } => {
                self.ctx.taint().mark();
                if self.ctx.record_taint() {
                    observations.push(KernelObservation::RunTainted {
                        turn: self.turn,
                        source,
                    });
                }
            }
        }
        Ok(StepOutput {
            phase: self.phase,
            effects: Vec::new(),
            observations,
        })
    }

    /// Gives each call in `turn` an id no other call of this run has: a provider may omit ids,
    /// repeat one within a turn, or restart its numbering every turn. Ids that are already
    /// unique are kept, so the provider sees its own ids echoed back. Deterministic, so a
    /// replayed turn gets the same ids.
    pub fn issue_call_ids(
        issued: &mut BTreeSet<String>,
        turn_number: u32,
        turn: &mut ProviderTurnResult,
    ) {
        let mut rewritten = false;
        for (idx, call) in turn.tool_calls.iter_mut().enumerate() {
            if call.id.trim().is_empty() || issued.contains(&call.id) {
                let base = format!("ds_t{turn_number}_{idx}");
                let mut id = base.clone();
                let mut n = 1;
                while issued.contains(&id) {
                    id = format!("{base}_{n}");
                    n += 1;
                }
                call.id = id;
                rewritten = true;
            }
            issued.insert(call.id.clone());
        }
        // A provider envelope echoes the raw turn, ids included: replaying it would contradict
        // the ids the tool results now answer, so the turn is rendered from its calls instead.
        if rewritten {
            turn.replay_envelope = None;
        }
    }

    fn handle_provider_turn(
        &mut self,
        effect_id: EffectId,
        mut turn: ProviderTurnResult,
    ) -> Result<StepOutput, KernelFault> {
        if self.phase != RunPhase::AwaitingHost {
            return Err(KernelFault::UnexpectedInput {
                input: "provider_turn".into(),
                phase: self.phase_label().into(),
            });
        }
        let expected = self
            .pending_provider_effect
            .as_ref()
            .ok_or_else(|| KernelFault::UnknownEffectId(effect_id.0.clone()))?;
        if expected != &effect_id {
            return Err(KernelFault::UnknownEffectId(effect_id.0));
        }
        self.pending_provider_effect = None;
        self.pending_provider_notices = None;
        self.replay_provider = false;
        Self::issue_call_ids(&mut self.issued_call_ids, self.turn, &mut turn);

        if let Some(usage) = turn.usage {
            self.budget_used.input_tokens = self
                .budget_used
                .input_tokens
                .saturating_add(usage.input_tokens as u64);
            self.budget_used.output_tokens = self
                .budget_used
                .output_tokens
                .saturating_add(usage.output_tokens as u64);
            self.budget_used.cache_read_tokens = self
                .budget_used
                .cache_read_tokens
                .saturating_add(usage.cache_read_tokens as u64);
            self.budget_used.cache_write_tokens = self
                .budget_used
                .cache_write_tokens
                .saturating_add(usage.cache_write_tokens as u64);
            self.budget_used.total_tokens = self
                .budget_used
                .total_tokens
                .saturating_add(usage.input_tokens as u64 + usage.output_tokens as u64);
            if usage.input_tokens > 0 {
                self.last_observed_input_tokens = Some(usage.input_tokens);
            }
        }

        if self.final_report_turn || turn.tool_calls.is_empty() {
            // A final answer may consume the last token. A provider overrun still counts in full.
            let reason = match self.config.budget.max_tokens {
                Some(limit) if self.budget_used.total_tokens > limit => {
                    TerminationReason::MaxTokens
                }
                _ if self.final_report_turn => TerminationReason::NoProgress,
                _ => TerminationReason::Completed,
            };
            self.ctx.append_final_assistant_only(turn.content.clone());
            return Ok(self.finish_terminal(reason, turn.content, None));
        }

        if let Some(reason) = self.check_hard_budget_before_tools() {
            self.ctx.append_final_assistant_only(turn.content.clone());
            return Ok(self.finish_terminal(reason, turn.content, None));
        }

        self.enter_turn_settlement(turn)
    }

    fn check_hard_budget_before_tools(&self) -> Option<TerminationReason> {
        if self.turn >= self.config.budget.max_turns {
            return Some(TerminationReason::MaxTurns);
        }
        if let Some(max_tok) = self.config.budget.max_tokens {
            if self.budget_used.total_tokens >= max_tok {
                return Some(TerminationReason::MaxTokens);
            }
        }
        if let Some(max_ms) = self.config.budget.max_wall_clock_ms {
            if self.budget_used.elapsed_ms >= max_ms {
                return Some(TerminationReason::MaxWallClock);
            }
        }
        None
    }

    fn enter_turn_settlement(
        &mut self,
        turn: ProviderTurnResult,
    ) -> Result<StepOutput, KernelFault> {
        let mut observations = Vec::new();
        let exposed_schemas = self.ctx.exposed_tools(
            &self.config.tools,
            self.config.exposure_baseline.as_deref(),
            &self.governance,
            true,
        );
        let exposed_names: BTreeSet<String> = exposed_schemas.into_iter().map(|s| s.name).collect();

        let mut settlement = TurnSettlement::from_turn(turn);

        // ── Phase A: Kernel instant meta-tools (`note`, `update_plan`) ─────
        for call in &settlement.assistant_turn.tool_calls {
            if !exposed_names.contains(&call.name) {
                continue;
            }
            if call.name == voice::NOTE_TOOL_NAME {
                let res = self.exec_note_tool(call);
                settlement.settled.insert(call.id.clone(), res);
            } else if call.name == voice::UPDATE_PLAN_TOOL_NAME {
                let res = self.exec_update_plan_tool(call);
                settlement.settled.insert(call.id.clone(), res);
            }
        }

        // ── Phase B: RepeatFuse + Unexposed + Governance ───────────────────
        match self
            .repeat_fuse
            .observe_turn(&settlement.assistant_turn.tool_calls, &exposed_names)
        {
            RepeatFuseOutcome::TerminateNoProgress { streak, signature } => {
                observations.push(KernelObservation::RepeatFuseTriggered {
                    turn: self.turn,
                    streak,
                    stage: "terminate".into(),
                });
                for id in &settlement.ordered_call_ids {
                    if !settlement.settled.contains_key(id) {
                        let name = settlement
                            .call_map
                            .get(id)
                            .map(|c| c.name.clone())
                            .unwrap_or_default();
                        settlement.settled.insert(
                            id.clone(),
                            StoredToolResult {
                                call_id: id.clone(),
                                tool_name: name,
                                content: voice::repeat_fuse_denied_message(streak, &signature),
                                is_error: true,
                                external_handle: None,
                                attachments: Vec::new(),
                            },
                        );
                    }
                }
                self.commit_settlement(settlement, &mut observations);
                self.final_report_turn = true;
                self.ctx
                    .push_notice(voice::repeat_fuse_final_report_notice(streak));
                return Ok(self.emit_next_provider_call_with_tools(
                    &mut observations,
                    false,
                    false,
                ));
            }
            RepeatFuseOutcome::DenyTurn { streak, signature } => {
                observations.push(KernelObservation::RepeatFuseTriggered {
                    turn: self.turn,
                    streak,
                    stage: "deny".into(),
                });
                for id in &settlement.ordered_call_ids {
                    if !settlement.settled.contains_key(id) {
                        let name = settlement
                            .call_map
                            .get(id)
                            .map(|c| c.name.clone())
                            .unwrap_or_default();
                        settlement.settled.insert(
                            id.clone(),
                            StoredToolResult {
                                call_id: id.clone(),
                                tool_name: name,
                                content: voice::repeat_fuse_denied_message(streak, &signature),
                                is_error: true,
                                external_handle: None,
                                attachments: Vec::new(),
                            },
                        );
                    }
                }
                self.commit_settlement(settlement, &mut observations);
                return Ok(self.emit_next_provider_call(&mut observations, true));
            }
            RepeatFuseOutcome::Pass => {}
        }

        let mut dispatch_candidates: Vec<(ToolCall, bool)> = Vec::new();
        for id in &settlement.ordered_call_ids {
            if settlement.settled.contains_key(id) {
                continue;
            }
            let call = settlement.call_map.get(id).expect("call exists").clone();
            if !exposed_names.contains(&call.name) {
                settlement.settled.insert(
                    call.id.clone(),
                    StoredToolResult {
                        call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: voice::unexposed_tool_refusal(&call.name),
                        is_error: true,
                        external_handle: None,
                        attachments: Vec::new(),
                    },
                );
                continue;
            }

            let verdict = match self.governance.evaluate(&call, self.last_now_ms) {
                // The host's classifier only sees host tools, so nobody would check this call.
                // `read_result` returns the rest of a result the run already has.
                GovernanceVerdict::AutoOrDefer { .. }
                    if voice::is_kernel_meta_tool(&call.name)
                        && call.name != voice::READ_RESULT_TOOL_NAME =>
                {
                    GovernanceVerdict::Defer {
                        reason: voice::unclassified_kernel_tool_reason(&call.name),
                    }
                }
                verdict => verdict,
            };
            if !matches!(verdict, GovernanceVerdict::Allow) {
                observations.push(KernelObservation::ToolGated {
                    turn: self.turn,
                    call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    verdict: verdict.label().into(),
                    reason: match &verdict {
                        GovernanceVerdict::Allow => String::new(),
                        GovernanceVerdict::RateLimited { reason }
                        | GovernanceVerdict::AutoOrDefer { reason }
                        | GovernanceVerdict::Defer { reason }
                        | GovernanceVerdict::Deny { reason, .. } => reason.clone(),
                    },
                });
            }

            match verdict {
                GovernanceVerdict::Deny { reason, .. }
                | GovernanceVerdict::RateLimited { reason } => {
                    settlement.settled.insert(
                        call.id.clone(),
                        StoredToolResult {
                            call_id: call.id.clone(),
                            tool_name: call.name.clone(),
                            content: voice::governance_denied_message(&reason),
                            is_error: true,
                            external_handle: None,
                            attachments: Vec::new(),
                        },
                    );
                }
                GovernanceVerdict::Defer { reason } => {
                    settlement.parked_approvals.push(ApprovalRequestItem {
                        call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        arguments_json: call.arguments.clone(),
                        policy_reason: reason,
                        risk_hint: None,
                    });
                }
                GovernanceVerdict::Allow => {
                    dispatch_candidates.push((call, false));
                }
                GovernanceVerdict::AutoOrDefer { .. } => {
                    dispatch_candidates.push((call, true));
                }
            }
        }

        // ── Phase C: Approval parking vs parallel dispatch ─────────────────
        if !settlement.parked_approvals.is_empty() {
            for (call, risk_check) in dispatch_candidates {
                if risk_check {
                    settlement.parked_risk_checked.insert(call.id.clone());
                }
                settlement.parked_calls.push(call);
            }
            let approvals = std::mem::take(&mut settlement.parked_approvals);
            self.turn_settlement = Some(settlement);
            return Ok(self.emit_suspend(
                SuspensionKind::Approval {
                    requests: approvals,
                },
                observations,
            ));
        }

        self.dispatch_or_commit(
            settlement,
            dispatch_candidates,
            &BTreeSet::new(),
            observations,
        )
    }

    /// `human_approved` names the calls a human approved in the suspension being resolved; only
    /// their dispatch in this effect carries `AuthorizedToolCall::human_approved`.
    fn dispatch_or_commit(
        &mut self,
        mut settlement: TurnSettlement,
        dispatch_candidates: Vec<(ToolCall, bool)>,
        human_approved: &BTreeSet<String>,
        observations: Vec<KernelObservation>,
    ) -> Result<StepOutput, KernelFault> {
        let mut resource_ops = Vec::new();
        let mut host_calls = Vec::new();

        for (call, requires_risk_check) in dispatch_candidates {
            if voice::is_kernel_meta_tool(&call.name) {
                match self.prepare_resource_op(&call) {
                    Ok(req) => resource_ops.push(req),
                    Err(err_msg) => {
                        settlement.settled.insert(
                            call.id.clone(),
                            StoredToolResult {
                                call_id: call.id.clone(),
                                tool_name: call.name.clone(),
                                content: err_msg,
                                is_error: true,
                                external_handle: None,
                                attachments: Vec::new(),
                            },
                        );
                    }
                }
            } else {
                let approved = human_approved.contains(&call.id);
                host_calls.push(AuthorizedToolCall {
                    call,
                    requires_risk_check,
                    human_approved: approved,
                });
            }
        }

        let mut effects = Vec::new();
        for req in resource_ops {
            let eff_id = self.alloc_effect_id();
            settlement.pending_effects.insert(
                eff_id.clone(),
                PendingEffectKind::ResourceOp {
                    call_id: req.call_id().to_string(),
                },
            );
            effects.push(EffectEnvelope {
                effect_id: eff_id,
                effect: KernelEffect::ResourceOp(req),
            });
        }
        if !host_calls.is_empty() {
            let eff_id = self.alloc_effect_id();
            let call_ids = host_calls.iter().map(|c| c.call.id.clone()).collect();
            let risk_check_call_ids = host_calls
                .iter()
                .filter(|c| c.requires_risk_check)
                .map(|c| c.call.id.clone())
                .collect();
            let human_approved_call_ids = host_calls
                .iter()
                .filter(|c| c.human_approved)
                .map(|c| c.call.id.clone())
                .collect();
            settlement.pending_effects.insert(
                eff_id.clone(),
                PendingEffectKind::ExecuteTools {
                    call_ids,
                    risk_check_call_ids,
                    human_approved_call_ids,
                },
            );
            effects.push(EffectEnvelope {
                effect_id: eff_id,
                effect: KernelEffect::ExecuteTools { calls: host_calls },
            });
        }

        if !effects.is_empty() {
            self.turn_settlement = Some(settlement);
            self.phase = RunPhase::AwaitingHost;
            return Ok(StepOutput {
                phase: self.phase,
                effects,
                observations,
            });
        }

        // Could still have queued suspensions or parked approvals from an earlier effect
        self.advance_after_effects_drained(settlement, observations)
    }

    fn advance_after_effects_drained(
        &mut self,
        mut settlement: TurnSettlement,
        mut observations: Vec<KernelObservation>,
    ) -> Result<StepOutput, KernelFault> {
        if !settlement.pending_effects.is_empty() {
            self.turn_settlement = Some(settlement);
            self.phase = RunPhase::AwaitingHost;
            return Ok(StepOutput {
                phase: self.phase,
                effects: Vec::new(),
                observations,
            });
        }

        if !settlement.parked_approvals.is_empty() {
            let approvals = std::mem::take(&mut settlement.parked_approvals);
            self.turn_settlement = Some(settlement);
            return Ok(self.emit_suspend(
                SuspensionKind::Approval {
                    requests: approvals,
                },
                observations,
            ));
        }

        if !settlement.queued_suspensions.is_empty() {
            let kind = settlement.queued_suspensions.remove(0);
            self.turn_settlement = Some(settlement);
            return Ok(self.emit_suspend(kind, observations));
        }

        debug_assert!(settlement.all_settled());
        self.commit_settlement(settlement, &mut observations);
        Ok(self.emit_next_provider_call(&mut observations, true))
    }

    fn handle_tool_results(
        &mut self,
        effect_id: EffectId,
        results: Vec<ToolResultEnvelope>,
    ) -> Result<StepOutput, KernelFault> {
        if self.phase != RunPhase::AwaitingHost {
            return Err(KernelFault::UnexpectedInput {
                input: "tool_results".into(),
                phase: self.phase_label().into(),
            });
        }
        let mut settlement = self
            .turn_settlement
            .take()
            .ok_or_else(|| KernelFault::UnknownEffectId(effect_id.0.clone()))?;

        let expected_ids = match settlement.pending_effects.remove(&effect_id) {
            Some(PendingEffectKind::ExecuteTools { call_ids, .. }) => call_ids,
            Some(PendingEffectKind::ResourceOp { .. }) => {
                self.turn_settlement = Some(settlement);
                return Err(KernelFault::EffectKindMismatch {
                    effect_id: effect_id.0,
                    expected: "resource_op".into(),
                    got: "tool_results".into(),
                });
            }
            None => {
                self.turn_settlement = Some(settlement);
                return Err(KernelFault::UnknownEffectId(effect_id.0));
            }
        };

        let expected_set: BTreeSet<String> = expected_ids.into_iter().collect();
        for env in results {
            let cid = env.call_id().to_string();
            if !expected_set.contains(&cid) {
                self.turn_settlement = Some(settlement);
                return Err(KernelFault::InvalidConfig(format!(
                    "unexpected call_id '{cid}' in tool_results for '{}'",
                    effect_id.0
                )));
            }
            self.ingest_tool_envelope(&mut settlement, env);
        }

        self.advance_after_effects_drained(settlement, Vec::new())
    }

    fn ingest_tool_envelope(&mut self, settlement: &mut TurnSettlement, env: ToolResultEnvelope) {
        let call_id = env.call_id().to_string();
        let tool_name = settlement
            .call_map
            .get(&call_id)
            .map(|c| c.name.clone())
            .unwrap_or_default();
        let original_args = settlement
            .call_map
            .get(&call_id)
            .map(|c| c.arguments.clone())
            .unwrap_or(serde_json::Value::Null);

        match env {
            ToolResultEnvelope::Inline {
                call_id,
                content,
                is_error,
                attachments,
                ..
            } => {
                settlement.settled.insert(
                    call_id.clone(),
                    StoredToolResult {
                        call_id,
                        tool_name,
                        content,
                        is_error,
                        external_handle: None,
                        attachments,
                    },
                );
            }
            ToolResultEnvelope::External {
                call_id,
                handle,
                is_error,
                attachments,
            } => {
                let preview = voice::external_result_preview(
                    &call_id,
                    handle.byte_len,
                    &handle.preview,
                    !self.governance.denies_tool(voice::READ_RESULT_TOOL_NAME),
                );
                self.ctx.register_handle(call_id.clone(), handle.clone());
                settlement.settled.insert(
                    call_id.clone(),
                    StoredToolResult {
                        call_id,
                        tool_name,
                        content: preview,
                        is_error,
                        external_handle: Some(handle),
                        attachments,
                    },
                );
            }
            ToolResultEnvelope::DeferRequested {
                call_id,
                reason,
                risk_hint,
            } => {
                settlement.parked_approvals.push(ApprovalRequestItem {
                    call_id,
                    tool_name,
                    arguments_json: original_args,
                    policy_reason: reason,
                    risk_hint,
                });
            }
            ToolResultEnvelope::AsyncPending {
                call_id,
                external_job_id,
                summary,
            } => {
                settlement
                    .queued_suspensions
                    .push(SuspensionKind::ExternalTool {
                        call_id,
                        tool_name,
                        external_job_id,
                        summary,
                    });
            }
            ToolResultEnvelope::ChildRunsPending {
                call_id,
                child_run_ids,
                wait_mode,
                metadata,
            } => {
                settlement
                    .queued_suspensions
                    .push(SuspensionKind::ChildRuns {
                        call_id,
                        child_run_ids,
                        wait_mode,
                        metadata,
                    });
            }
        }
    }

    fn handle_resource_result(
        &mut self,
        effect_id: EffectId,
        result: ResourceOpResult,
    ) -> Result<StepOutput, KernelFault> {
        if self.phase != RunPhase::AwaitingHost {
            return Err(KernelFault::UnexpectedInput {
                input: "resource_result".into(),
                phase: self.phase_label().into(),
            });
        }
        let mut settlement = self
            .turn_settlement
            .take()
            .ok_or_else(|| KernelFault::UnknownEffectId(effect_id.0.clone()))?;

        let expected_call_id = match settlement.pending_effects.remove(&effect_id) {
            Some(PendingEffectKind::ResourceOp { call_id }) => call_id,
            Some(PendingEffectKind::ExecuteTools { .. }) => {
                self.turn_settlement = Some(settlement);
                return Err(KernelFault::EffectKindMismatch {
                    effect_id: effect_id.0,
                    expected: "execute_tools".into(),
                    got: "resource_result".into(),
                });
            }
            None => {
                self.turn_settlement = Some(settlement);
                return Err(KernelFault::UnknownEffectId(effect_id.0));
            }
        };

        if result.call_id() != expected_call_id {
            self.turn_settlement = Some(settlement);
            return Err(KernelFault::InvalidConfig(format!(
                "resource_result call_id '{}' does not match expected '{}'",
                result.call_id(),
                expected_call_id
            )));
        }

        let mut observations = Vec::new();
        let tool_name = settlement
            .call_map
            .get(&expected_call_id)
            .map(|c| c.name.clone())
            .unwrap_or_default();

        let stored = match result {
            ResourceOpResult::PayloadPage {
                call_id,
                content,
                total_bytes,
                has_more,
            } => StoredToolResult {
                call_id,
                tool_name,
                content: format!("{content}\n[total_bytes={total_bytes}, has_more={has_more}]"),
                is_error: false,
                external_handle: None,
                attachments: Vec::new(),
            },
            ResourceOpResult::SkillBody {
                call_id,
                skill_name,
                body,
            } => {
                let lease = self.ctx.activate_skill(&skill_name, body.clone());
                observations.push(KernelObservation::SkillActivated {
                    turn: self.turn,
                    skill_name: skill_name.clone(),
                    lease_turns: lease,
                });
                StoredToolResult {
                    call_id,
                    tool_name,
                    content: format!("[skill:{skill_name} activated]\n{body}"),
                    is_error: false,
                    external_handle: None,
                    attachments: Vec::new(),
                }
            }
            ResourceOpResult::MemoryContent { call_id, content } => StoredToolResult {
                call_id,
                tool_name,
                content,
                is_error: false,
                external_handle: None,
                attachments: Vec::new(),
            },
            ResourceOpResult::MemoryProposed {
                call_id,
                record_id,
                accepted,
                message,
            } => StoredToolResult {
                call_id,
                tool_name,
                content: format!(
                    "[MEMORY PROPOSAL record_id={record_id} accepted={accepted}] {message}"
                ),
                is_error: !accepted,
                external_handle: None,
                attachments: Vec::new(),
            },
            ResourceOpResult::Error { call_id, message } => StoredToolResult {
                call_id,
                tool_name,
                content: message,
                is_error: true,
                external_handle: None,
                attachments: Vec::new(),
            },
        };

        settlement.settled.insert(expected_call_id, stored);
        self.advance_after_effects_drained(settlement, observations)
    }

    fn handle_suspension_resolved(
        &mut self,
        suspension_id: SuspensionId,
        resolution: SuspensionResolution,
    ) -> Result<StepOutput, KernelFault> {
        if self.phase != RunPhase::Suspended {
            return Err(KernelFault::UnexpectedInput {
                input: "suspension_resolved".into(),
                phase: self.phase_label().into(),
            });
        }
        let mut settlement = self.turn_settlement.take().ok_or_else(|| {
            KernelFault::CorruptSnapshot("missing turn_settlement while suspended".into())
        })?;
        let spec = settlement.active_suspension.take().ok_or_else(|| {
            KernelFault::CorruptSnapshot("missing active_suspension while suspended".into())
        })?;

        if spec.suspension_id != suspension_id {
            settlement.active_suspension = Some(spec.clone());
            self.turn_settlement = Some(settlement);
            return Err(KernelFault::SuspensionMismatch {
                expected: spec.suspension_id.0,
                got: suspension_id.0,
            });
        }

        let mut observations = vec![KernelObservation::RunResumed {
            turn: self.turn,
            suspension_id,
        }];
        let mut dispatch_candidates: Vec<(ToolCall, bool)> = Vec::new();
        let mut human_approved: BTreeSet<String> = BTreeSet::new();

        match (spec.kind, resolution) {
            (
                SuspensionKind::Approval { requests },
                SuspensionResolution::Approval {
                    decisions,
                    abort_turn_on_deny,
                },
            ) => {
                let decision_map: BTreeMap<String, ApprovalDecision> = decisions
                    .into_iter()
                    .map(|d| (d.call_id.clone(), d))
                    .collect();
                let mut any_denied = false;
                for req in requests {
                    match decision_map.get(&req.call_id) {
                        Some(d) if d.approved => {
                            if let Some(call) = settlement.call_map.get(&req.call_id).cloned() {
                                // Already explicitly approved by human; do not re-trigger risk check.
                                human_approved.insert(call.id.clone());
                                dispatch_candidates.push((call, false));
                            }
                        }
                        Some(d) => {
                            any_denied = true;
                            settlement.settled.insert(
                                req.call_id.clone(),
                                StoredToolResult {
                                    call_id: req.call_id,
                                    tool_name: req.tool_name,
                                    content: voice::approval_denied_message(
                                        &d.responder,
                                        d.reason.as_deref(),
                                    ),
                                    is_error: true,
                                    external_handle: None,
                                    attachments: Vec::new(),
                                },
                            );
                        }
                        None => {
                            any_denied = true;
                            settlement.settled.insert(
                                req.call_id.clone(),
                                StoredToolResult {
                                    call_id: req.call_id,
                                    tool_name: req.tool_name,
                                    content: voice::approval_denied_message(
                                        "system",
                                        Some("no approval decision supplied (fail-closed)"),
                                    ),
                                    is_error: true,
                                    external_handle: None,
                                    attachments: Vec::new(),
                                },
                            );
                        }
                    }
                }

                let parked = std::mem::take(&mut settlement.parked_calls);
                let risk_set = std::mem::take(&mut settlement.parked_risk_checked);
                for call in parked {
                    if abort_turn_on_deny && any_denied {
                        settlement.settled.insert(
                            call.id.clone(),
                            StoredToolResult {
                                call_id: call.id,
                                tool_name: call.name,
                                content: "call skipped: turn aborted after approval denial".into(),
                                is_error: true,
                                external_handle: None,
                                attachments: Vec::new(),
                            },
                        );
                    } else {
                        let rc = risk_set.contains(&call.id);
                        dispatch_candidates.push((call, rc));
                    }
                }
            }
            (
                SuspensionKind::ExternalTool { call_id, .. },
                SuspensionResolution::ExternalToolResult { result: env },
            ) => {
                if env.call_id() != call_id {
                    return Err(KernelFault::InvalidConfig(format!(
                        "external tool resolution call_id '{}' expected '{call_id}'",
                        env.call_id()
                    )));
                }
                self.ingest_tool_envelope(&mut settlement, env);
            }
            (
                SuspensionKind::ChildRuns { call_id, .. },
                SuspensionResolution::ChildRunsResult {
                    call_id: r_id,
                    output,
                    is_error,
                },
            ) => {
                if r_id != call_id {
                    return Err(KernelFault::InvalidConfig(format!(
                        "child runs resolution call_id '{r_id}' expected '{call_id}'"
                    )));
                }
                let tool_name = settlement
                    .call_map
                    .get(&call_id)
                    .map(|c| c.name.clone())
                    .unwrap_or_default();
                settlement.settled.insert(
                    call_id.clone(),
                    StoredToolResult {
                        call_id,
                        tool_name,
                        content: output,
                        is_error,
                        external_handle: None,
                        attachments: Vec::new(),
                    },
                );
            }
            (kind, SuspensionResolution::TimedOut { reason }) => {
                let ids: Vec<String> = match kind {
                    SuspensionKind::Approval { requests } => {
                        requests.into_iter().map(|r| r.call_id).collect()
                    }
                    SuspensionKind::ExternalTool { call_id, .. }
                    | SuspensionKind::ChildRuns { call_id, .. } => vec![call_id],
                };
                for cid in ids {
                    let tool_name = settlement
                        .call_map
                        .get(&cid)
                        .map(|c| c.name.clone())
                        .unwrap_or_default();
                    settlement.settled.insert(
                        cid.clone(),
                        StoredToolResult {
                            call_id: cid,
                            tool_name,
                            content: format!("suspension timed out: {reason}"),
                            is_error: true,
                            external_handle: None,
                            attachments: Vec::new(),
                        },
                    );
                }
                for call in std::mem::take(&mut settlement.parked_calls) {
                    settlement.settled.insert(
                        call.id.clone(),
                        StoredToolResult {
                            call_id: call.id,
                            tool_name: call.name,
                            content: format!("skipped due to suspension timeout: {reason}"),
                            is_error: true,
                            external_handle: None,
                            attachments: Vec::new(),
                        },
                    );
                }
            }
            (kind, res) => {
                return Err(KernelFault::UnexpectedInput {
                    input: format!("suspension_resolved({res:?})"),
                    phase: format!("suspended({kind:?})"),
                });
            }
        }

        if !dispatch_candidates.is_empty() {
            // Back to the order the model proposed: `tool_gate` runs approved writes in that order.
            let order: BTreeMap<&String, usize> = settlement
                .ordered_call_ids
                .iter()
                .enumerate()
                .map(|(i, id)| (id, i))
                .collect();
            dispatch_candidates.sort_by_key(|(call, _)| order.get(&call.id).copied());
            return self.dispatch_or_commit(
                settlement,
                dispatch_candidates,
                &human_approved,
                observations,
            );
        }
        let _ = &mut observations;
        self.advance_after_effects_drained(settlement, observations)
    }

    fn emit_suspend(
        &mut self,
        kind: SuspensionKind,
        mut observations: Vec<KernelObservation>,
    ) -> StepOutput {
        let suspension_id = self.alloc_suspension_id();
        let kind_label = match &kind {
            SuspensionKind::Approval { .. } => "approval",
            SuspensionKind::ExternalTool { .. } => "external_tool",
            SuspensionKind::ChildRuns { .. } => "child_runs",
        };
        let expires_at_ms = match &kind {
            SuspensionKind::Approval { .. } => self
                .config
                .approval_timeout_ms
                .map(|ms| self.last_now_ms.saturating_add(ms)),
            _ => None,
        };
        let spec = SuspensionSpec {
            suspension_id: suspension_id.clone(),
            kind,
            expires_at_ms,
        };
        if let Some(ref mut settlement) = self.turn_settlement {
            settlement.active_suspension = Some(spec.clone());
        }
        self.phase = RunPhase::Suspended;
        observations.push(KernelObservation::RunSuspended {
            turn: self.turn,
            suspension_id,
            suspension_kind: kind_label.into(),
        });
        let eff_id = self.alloc_effect_id();
        StepOutput {
            phase: self.phase,
            effects: vec![EffectEnvelope {
                effect_id: eff_id,
                effect: KernelEffect::Suspend(spec),
            }],
            observations,
        }
    }

    fn commit_settlement(
        &mut self,
        settlement: TurnSettlement,
        observations: &mut Vec<KernelObservation>,
    ) {
        let results = settlement.ordered_results();
        self.ctx.push_turn_unit(
            None,
            settlement.assistant_turn.content,
            settlement.assistant_turn.tool_calls,
            settlement.assistant_turn.replay_envelope,
            results,
        );
        for expired in self.ctx.sweep_expired_skill_leases() {
            observations.push(KernelObservation::SkillExpired {
                turn: self.turn,
                skill_name: expired,
            });
        }
    }

    fn emit_next_provider_call(
        &mut self,
        observations: &mut Vec<KernelObservation>,
        run_compaction: bool,
    ) -> StepOutput {
        self.emit_next_provider_call_with_tools(observations, run_compaction, true)
    }

    fn emit_next_provider_call_with_tools(
        &mut self,
        observations: &mut Vec<KernelObservation>,
        run_compaction: bool,
        allow_tools: bool,
    ) -> StepOutput {
        let mut effects = Vec::new();
        if run_compaction {
            let report = self.ctx.compact_if_needed(
                self.last_observed_input_tokens,
                &self.config.tools,
                self.config.exposure_baseline.as_deref(),
                &self.governance,
            );
            if let Some((used, budget)) = report.knowledge_budget_exceeded {
                observations.push(KernelObservation::KnowledgeBudgetExceeded {
                    turn: self.turn,
                    used_tokens: used,
                    budget_tokens: budget,
                });
            }
            if let Some(tier) = report.tier {
                observations.push(KernelObservation::ContextCompacted {
                    turn: self.turn,
                    tier: tier.into(),
                    archived_units: report
                        .archive_batch
                        .as_ref()
                        .map(|b| b.archived_units)
                        .unwrap_or(0),
                    tokens_freed: report.tokens_freed,
                });
            }
            if let Some(batch) = report.archive_batch {
                let eff_id = self.alloc_effect_id();
                effects.push(EffectEnvelope {
                    effect_id: eff_id,
                    effect: KernelEffect::ArchiveContext(batch),
                });
            }
        }

        self.turn += 1;
        self.budget_used.turns_used = self.turn;
        // `check_hard_budget_before_tools` refuses the tool calls of this turn.
        if allow_tools && self.turn >= self.config.budget.max_turns && !self.config.tools.is_empty()
        {
            self.ctx.push_notice(voice::last_turn_notice());
        }

        let req = self.ctx.render_request(
            self.turn,
            &self.config.tools,
            self.config.exposure_baseline.as_deref(),
            &self.governance,
            allow_tools,
        );
        // Volatile notices are delivered for this single request and cleared after rendering.
        self.pending_provider_notices = Some(self.ctx.drain_notices());
        self.settlement_state_turn = Some(req.state_turn.clone());

        self.budget_used.kernel_text_tokens = self
            .budget_used
            .kernel_text_tokens
            .saturating_add(req.kernel_text_tokens as u64);

        observations.push(KernelObservation::ContextPrepared {
            turn: self.turn,
            estimated_tokens: req.estimated_tokens,
            kernel_text_tokens: req.kernel_text_tokens,
            system_stable_hash: req.fingerprint.system_stable_hash.clone(),
            system_knowledge_hash: req.fingerprint.system_knowledge_hash.clone(),
            tools_hash: crate::context::tools_hash(&req.tools),
        });

        let eff_id = self.alloc_effect_id();
        self.pending_provider_effect = Some(eff_id.clone());
        self.phase = RunPhase::AwaitingHost;
        effects.push(EffectEnvelope {
            effect_id: eff_id,
            effect: KernelEffect::CallProvider(req),
        });

        StepOutput {
            phase: self.phase,
            effects,
            observations: std::mem::take(observations),
        }
    }

    fn finish_cancelled(&mut self, reason: CancelReason) -> StepOutput {
        self.finish_terminal(
            TerminationReason::Cancelled,
            format!("cancelled: {reason:?}"),
            None,
        )
    }

    fn finish_terminal(
        &mut self,
        reason: TerminationReason,
        output: String,
        fault: Option<String>,
    ) -> StepOutput {
        self.phase = RunPhase::Terminal;
        self.pending_provider_effect = None;
        self.pending_provider_notices = None;
        self.replay_provider = false;
        self.turn_settlement = None;
        let term = RunTerminal {
            reason,
            output,
            usage: self.budget_used,
            fault,
        };
        self.terminal = Some(term.clone());
        let eff_id = self.alloc_effect_id();
        StepOutput {
            phase: RunPhase::Terminal,
            effects: vec![EffectEnvelope {
                effect_id: eff_id,
                effect: KernelEffect::Complete(term),
            }],
            observations: vec![KernelObservation::RunCompleted {
                turn: self.turn,
                reason,
                total_tokens: self.budget_used.total_tokens,
            }],
        }
    }

    // ── Meta-tool helpers ───────────────────────────────────────────────────

    fn exec_note_tool(&mut self, call: &ToolCall) -> StoredToolResult {
        let action = call
            .arguments
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let id = call
            .arguments
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        if id.is_empty() {
            return StoredToolResult {
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                content: "note requires non-empty string 'id'".into(),
                is_error: true,
                external_handle: None,
                attachments: Vec::new(),
            };
        }

        let res = match action {
            "upsert" => {
                let kind = call
                    .arguments
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("state")
                    .to_string();
                let Some(content) = call.arguments.get("content").and_then(|v| v.as_str()) else {
                    return StoredToolResult {
                        call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: "note upsert requires string 'content'".into(),
                        is_error: true,
                        external_handle: None,
                        attachments: Vec::new(),
                    };
                };
                let derived_from = call
                    .arguments
                    .get("derived_from")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                self.ctx
                    .upsert_note(id, kind, content.to_string(), derived_from)
            }
            "delete" => self.ctx.delete_note(&id),
            other => Err(format!(
                "invalid note action '{other}'; expected 'upsert' or 'delete'"
            )),
        };

        match res {
            Ok(msg) => StoredToolResult {
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                content: msg,
                is_error: false,
                external_handle: None,
                attachments: Vec::new(),
            },
            Err(err) => StoredToolResult {
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                content: err,
                is_error: true,
                external_handle: None,
                attachments: Vec::new(),
            },
        }
    }

    fn exec_update_plan_tool(&mut self, call: &ToolCall) -> StoredToolResult {
        let plan = call
            .arguments
            .get("plan")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            });
        let current_step = call
            .arguments
            .get("current_step")
            .and_then(|v| v.as_str())
            .map(String::from);
        let directives = call
            .arguments
            .get("directives")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            });
        let preserved_refs = call
            .arguments
            .get("preserved_refs")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            });

        match self.ctx.apply_task_update(
            TaskUpdateInput {
                plan,
                current_step,
                directives,
                preserved_refs,
            },
            Authority::Model,
        ) {
            Ok(()) => StoredToolResult {
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                content: "plan updated".into(),
                is_error: false,
                external_handle: None,
                attachments: Vec::new(),
            },
            Err(err) => StoredToolResult {
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                content: err,
                is_error: true,
                external_handle: None,
                attachments: Vec::new(),
            },
        }
    }

    fn prepare_resource_op(&self, call: &ToolCall) -> Result<ResourceOpRequest, String> {
        match call.name.as_str() {
            voice::SKILL_TOOL_NAME => {
                let name = call
                    .arguments
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "skill requires string 'name'".to_string())?;
                if self.ctx.skill_catalog().get(name).is_none() {
                    return Err(voice::unknown_skill_refusal(name));
                }
                Ok(ResourceOpRequest::ReadSkillBody {
                    call_id: call.id.clone(),
                    skill_name: name.to_string(),
                })
            }
            voice::READ_RESULT_TOOL_NAME => {
                let target = call
                    .arguments
                    .get("call_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "read_result requires string 'call_id'".to_string())?;
                let handle = self
                    .ctx
                    .get_handle(target)
                    .ok_or_else(|| voice::unknown_handle_refusal(target))?;
                let offset = call
                    .arguments
                    .get("offset")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let limit = call
                    .arguments
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(8192);
                Ok(ResourceOpRequest::ReadPayloadPage {
                    call_id: call.id.clone(),
                    blob_ref: handle.blob_ref.clone(),
                    offset,
                    limit,
                })
            }
            voice::MEMORY_READ_TOOL_NAME => {
                let record_id = call
                    .arguments
                    .get("record_id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                let query = call
                    .arguments
                    .get("query")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
                if record_id.is_none() && query.is_none() {
                    return Err("memory_read requires 'record_id' or 'query'".into());
                }
                let top_k = match call.arguments.get("top_k") {
                    None => 5,
                    Some(value) => value
                        .as_u64()
                        .filter(|k| (1..=voice::MEMORY_READ_MAX_RESULTS).contains(k))
                        .ok_or_else(|| {
                            format!(
                                "memory_read requires integer 'top_k' from 1 to {}",
                                voice::MEMORY_READ_MAX_RESULTS
                            )
                        })? as u32,
                };
                Ok(ResourceOpRequest::ReadMemory {
                    call_id: call.id.clone(),
                    record_id,
                    query,
                    top_k,
                })
            }
            voice::PROPOSE_MEMORY_TOOL_NAME => {
                let slot = call
                    .arguments
                    .get("slot")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "propose_memory requires 'slot'".to_string())?;
                if !matches!(slot, "preferences" | "active_tasks") {
                    return Err(format!(
                        "slot '{slot}' is read-only to the model; allowed: preferences, active_tasks"
                    ));
                }
                let name = call
                    .arguments
                    .get("name")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "propose_memory requires 'name'".to_string())?;
                let summary = call
                    .arguments
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "propose_memory requires 'summary'".to_string())?;
                let content = call
                    .arguments
                    .get("content")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "propose_memory requires 'content'".to_string())?;
                let derived_from = call
                    .arguments
                    .get("derived_from")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                Ok(ResourceOpRequest::ProposeMemory {
                    call_id: call.id.clone(),
                    slot: slot.to_string(),
                    name: name.to_string(),
                    summary: summary.to_string(),
                    content: content.to_string(),
                    derived_from,
                })
            }
            other => Err(format!("unsupported resource meta-tool '{other}'")),
        }
    }
}
