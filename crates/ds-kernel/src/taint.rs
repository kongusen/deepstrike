use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The run's taint (INV-11): set once untrusted content entered the run, and never cleared.
///
/// The kernel owns it. Hosts report sources through a clone while tools are still running, which
/// takes effect at once for every later decision. The kernel records the change at its next step,
/// so a step sees one value from start to end.
#[derive(Debug, Clone, Default)]
pub struct TaintLatch(Arc<AtomicBool>);

impl TaintLatch {
    pub fn new(tainted: bool) -> Self {
        Self(Arc::new(AtomicBool::new(tainted)))
    }

    pub fn mark(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}
