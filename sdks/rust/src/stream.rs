use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use tokio::sync::mpsc::{self, UnboundedReceiver};

use crate::{AgentSpec, RunAgentOptions, RunEvent, RunOutcome, SdkError, run_agent};

type ResultOfRun = Result<RunOutcome, SdkError>;

/// A live, single-consumer run. Polling the stream drives the run, so dropping
/// it never leaves a detached task. Check the outcome even after the last event.
#[must_use = "poll next() or await the outcome to execute the run"]
pub struct RunStream {
    events: UnboundedReceiver<RunEvent>,
    run: Pin<Box<dyn Future<Output = ResultOfRun> + Send>>,
    result: Option<ResultOfRun>,
}

/// Drive one run with its usual event callbacks and a live iterator.
pub fn stream_agent(
    spec: &AgentSpec,
    goal: impl Into<String>,
    mut opts: RunAgentOptions,
) -> RunStream {
    let (sender, events) = mpsc::unbounded_channel();
    let callback = opts.on_event.take();
    opts.on_event = Some(Arc::new(move |event| {
        if let Some(callback) = &callback {
            callback(event.clone());
        }
        let _ = sender.send(event);
    }));
    let spec = spec.clone();
    let goal = goal.into();
    RunStream {
        events,
        run: Box::pin(async move { run_agent(&spec, goal, opts).await }),
        result: None,
    }
}

impl RunStream {
    /// Read the next event. Errors are reported by `outcome` and `into_outcome`.
    pub async fn next(&mut self) -> Option<RunEvent> {
        if self.result.is_none() {
            tokio::select! {
                event = self.events.recv() => return event,
                result = &mut self.run => self.result = Some(result),
            }
        }
        self.events.try_recv().ok()
    }

    /// Finish without buffering further events and borrow the final result.
    pub async fn outcome(&mut self) -> Result<&RunOutcome, &SdkError> {
        if self.result.is_none() {
            self.events.close();
            self.result = Some(self.run.as_mut().await);
        }
        self.result.as_ref().unwrap().as_ref()
    }

    /// Final text when the run has ended, or None for a suspension.
    pub async fn text(&mut self) -> Result<Option<&str>, &SdkError> {
        match self.outcome().await? {
            RunOutcome::Suspended { .. } => Ok(None),
            RunOutcome::Completed { output, .. }
            | RunOutcome::Cancelled { output, .. }
            | RunOutcome::Failed { output, .. } => Ok(Some(output)),
        }
    }

    /// Take the result without cloning the snapshot or the error.
    pub async fn into_outcome(mut self) -> ResultOfRun {
        self.events.close();
        match self.result {
            Some(result) => result,
            None => self.run.await,
        }
    }
}
