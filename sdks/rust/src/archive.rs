use std::sync::Arc;

use ds_kernel::BudgetUsage;
use ds_runtime::AgentStore;
use serde_json::{Value, json};

use crate::{DecisionEvent, DriveRunContext, LlmProvider, RunOutcome, SdkError};

pub(crate) fn check_archive(metadata: Option<&Value>, enabled: bool) -> Result<(), SdkError> {
    ds_runtime::model_archive::check_archive(metadata, enabled)
        .map_err(|err| SdkError::DecisionArchive(Arc::new(err)))
}

/// Verify and return the stored decision prefix without invoking models or tools.
/// Use `AgentStore::load_decision_trace` to inspect its terminal flag.
pub fn replay_stored_decisions(
    store: &dyn AgentStore,
    tenant_id: &str,
    agent_id: &str,
    run_id: &str,
) -> Result<Vec<DecisionEvent>, SdkError> {
    let trace = store
        .load_decision_trace(tenant_id, agent_id, run_id)?
        .ok_or_else(|| SdkError::Other("decision_trace_not_found".into()))?;
    Ok(trace.replay(tenant_id, agent_id, run_id)?)
}

pub(crate) struct Archive {
    store: Arc<dyn AgentStore>,
    tenant_id: String,
    agent_id: String,
    run_id: String,
}

impl Archive {
    pub(crate) fn new(
        provider: &dyn LlmProvider,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Option<Self> {
        Some(Self {
            store: provider.decision_store()?,
            tenant_id: tenant_id.into(),
            agent_id: agent_id.into(),
            run_id: run_id.into(),
        })
    }

    pub(crate) fn for_context(ctx: &DriveRunContext) -> Option<Self> {
        Self::new(
            ctx.provider.as_ref(),
            &ctx.tenant_id,
            &ctx.agent_id,
            &ctx.run_id,
        )
    }

    pub(crate) fn append(&self, kind: &str, data: Value) -> Result<(), SdkError> {
        self.store
            .append_decision(DecisionEvent {
                tenant_id: self.tenant_id.clone(),
                agent_id: self.agent_id.clone(),
                run_id: self.run_id.clone(),
                kind: kind.into(),
                data,
            })
            .map_err(|err| SdkError::DecisionArchive(Arc::new(err)))
    }

    pub(crate) fn terminal(
        &self,
        status: &str,
        output: &str,
        usage: &BudgetUsage,
    ) -> Result<(), SdkError> {
        self.append(
            "terminal",
            json!({"status":status,"output":output,"usage":usage}),
        )
    }
}

/// Seal the parent only after its child coordinator has drained outstanding runs.
pub(crate) fn finish(
    ctx: &DriveRunContext,
    out: Result<RunOutcome, SdkError>,
) -> Result<RunOutcome, SdkError> {
    let outcome = out?;
    if let Some(log) = Archive::for_context(ctx) {
        let (status, output, usage) = match &outcome {
            RunOutcome::Completed { output, usage, .. } => ("completed", output, usage),
            RunOutcome::Cancelled { output, usage, .. } => ("cancelled", output, usage),
            RunOutcome::Failed { output, usage, .. } => ("failed", output, usage),
            RunOutcome::Suspended { .. } => return Ok(outcome),
        };
        if let Some(guard) = &ctx.lease_guard {
            guard.check()?;
        }
        log.terminal(status, output, usage)?;
        if let Some(guard) = &ctx.lease_guard {
            guard.check()?;
        }
    }
    Ok(outcome)
}
