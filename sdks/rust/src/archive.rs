use std::sync::Arc;

use ds_kernel::BudgetUsage;
use ds_runtime::AgentStore;
use serde_json::{Value, json};

use crate::advanced::{DecisionEvent, DriveRunContext};
use crate::{RunOutcome, SdkError};
use ds_runtime::model_archive::RunArchive;

pub(crate) fn check_archive(metadata: Option<&Value>, enabled: bool) -> Result<(), SdkError> {
    ds_runtime::model_archive::check_archive(metadata, enabled)
        .map_err(|err| SdkError::DecisionArchive(Arc::new(err)))
}

/// List archived run IDs, including unfinished runs. Use the last ID as the next cursor.
pub fn list_archives(
    store: &dyn AgentStore,
    tenant_id: &str,
    agent_id: &str,
    after_run_id: Option<&str>,
    limit: u32,
) -> Result<Vec<String>, SdkError> {
    if !(1..=1000).contains(&limit) {
        return Err(SdkError::InvalidArchiveLimit);
    }
    Ok(store.list_archives(tenant_id, agent_id, after_run_id, limit)?)
}

/// Read a run's verified decision history, or `None` if nothing was archived.
/// Model events carry their full request even though stores keep only what
/// changed. `complete` is false until the run's terminal event is stored.
pub fn read_archive(
    store: &dyn AgentStore,
    tenant_id: &str,
    agent_id: &str,
    run_id: &str,
) -> Result<Option<RunArchive>, SdkError> {
    store
        .load_decision_trace(tenant_id, agent_id, run_id)?
        .map(|trace| trace.archive(tenant_id, agent_id, run_id))
        .transpose()
        .map_err(|err| SdkError::DecisionArchive(Arc::new(err)))
}

pub(crate) fn missing_store(agent_id: &str) -> SdkError {
    SdkError::DecisionArchive(Arc::new(ds_runtime::RuntimeError::InvalidInput(format!(
        "decision_store_required: agent '{agent_id}' needs an archive store. Set RunAgentOptions.store or use AgentRuntime::new(store)."
    ))))
}

pub(crate) struct Archive {
    store: Arc<dyn AgentStore>,
    tenant_id: String,
    agent_id: String,
    run_id: String,
}

impl Archive {
    pub(crate) fn new(
        store: Option<Arc<dyn AgentStore>>,
        tenant_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> Option<Self> {
        Some(Self {
            store: store?,
            tenant_id: tenant_id.into(),
            agent_id: agent_id.into(),
            run_id: run_id.into(),
        })
    }

    /// An archived run must have a store to write to.
    pub(crate) fn for_context(ctx: &DriveRunContext) -> Result<Option<Self>, SdkError> {
        if !ctx.archive {
            return Ok(None);
        }
        let store = ctx
            .store
            .clone()
            .ok_or_else(|| missing_store(&ctx.agent_id))?;
        Ok(Self::new(
            Some(store),
            &ctx.tenant_id,
            &ctx.agent_id,
            &ctx.run_id,
        ))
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
    if let Some(log) = Archive::for_context(ctx)? {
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
