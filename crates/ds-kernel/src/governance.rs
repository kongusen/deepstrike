use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::abi::{
    GovernanceConstraint, GovernancePolicy, GovernanceRateLimit, PermissionAction, PermissionRule,
    RepeatFuseConfig, ToolCall,
};
use crate::voice;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GovernanceVerdict {
    Allow,
    RateLimited { reason: String },
    AutoOrDefer { reason: String },
    Defer { reason: String },
    Deny { stage: &'static str, reason: String },
}

impl GovernanceVerdict {
    fn severity(&self) -> u8 {
        match self {
            Self::Deny { .. } => 4,
            Self::Defer { .. } => 3,
            Self::AutoOrDefer { .. } => 2,
            Self::RateLimited { .. } => 1,
            Self::Allow => 0,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Allow => "allow",
            Self::RateLimited { .. } => "rate_limited",
            Self::AutoOrDefer { .. } => "auto_or_defer",
            Self::Defer { .. } => "defer",
            Self::Deny { .. } => "deny",
        }
    }
}

fn matches_glob(pattern: &str, tool_name: &str) -> bool {
    if pattern == "*" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return tool_name.starts_with(prefix);
    }
    if let Some(suffix) = pattern.strip_prefix('*') {
        return tool_name.ends_with(suffix);
    }
    pattern == tool_name
}

fn json_path<'a>(val: &'a serde_json::Value, path: &str) -> Option<&'a serde_json::Value> {
    let mut cur = val;
    for seg in path.split('.') {
        cur = cur.get(seg)?;
    }
    Some(cur)
}

#[derive(Debug, Clone)]
pub struct GovernancePipeline {
    default_action: PermissionAction,
    rules: Vec<PermissionRule>,
    vetoes: BTreeSet<String>,
    constraints: Vec<GovernanceConstraint>,
    rate_limits: BTreeMap<String, GovernanceRateLimit>,
    rate_windows: BTreeMap<String, Vec<u64>>,
    pub hide_denied_tools: bool,
}

impl GovernancePipeline {
    pub fn from_policy(policy: &GovernancePolicy) -> Self {
        let mut vetoes = BTreeSet::new();
        for v in &policy.vetoes {
            vetoes.insert(v.clone());
        }
        let mut rate_limits = BTreeMap::new();
        for rl in &policy.rate_limits {
            rate_limits.insert(rl.tool.clone(), rl.clone());
        }
        Self {
            default_action: policy.default_action,
            rules: policy.rules.clone(),
            vetoes,
            constraints: policy.constraints.clone(),
            rate_limits,
            rate_windows: BTreeMap::new(),
            hide_denied_tools: policy.hide_denied_tools,
        }
    }

    /// True if every invocation of `tool_name` is statically denied (Veto or Permission::Deny).
    /// `Defer` and `AutoOrDefer` keep the tool exposed so the model can propose it for gating.
    pub fn denies_tool(&self, tool_name: &str) -> bool {
        if self.vetoes.contains(tool_name) {
            return true;
        }
        matches!(self.resolve_permission(tool_name), PermissionAction::Deny)
    }

    fn resolve_permission(&self, tool_name: &str) -> PermissionAction {
        for rule in &self.rules {
            if matches_glob(&rule.tool_pattern, tool_name) {
                return rule.action;
            }
        }
        self.default_action
    }

    fn check_permission(&self, call: &ToolCall) -> GovernanceVerdict {
        match self.resolve_permission(&call.name) {
            PermissionAction::Allow => GovernanceVerdict::Allow,
            PermissionAction::Deny => GovernanceVerdict::Deny {
                stage: "permission",
                reason: format!("tool '{}' denied by permission policy", call.name),
            },
            PermissionAction::Defer => GovernanceVerdict::Defer {
                reason: format!("tool '{}' requires human approval", call.name),
            },
            PermissionAction::AutoOrDefer => GovernanceVerdict::AutoOrDefer {
                reason: format!(
                    "tool '{}' requires risk classification or approval",
                    call.name
                ),
            },
        }
    }

    fn check_veto(&self, call: &ToolCall) -> GovernanceVerdict {
        if self.vetoes.contains(&call.name) {
            GovernanceVerdict::Deny {
                stage: "veto",
                reason: format!("tool '{}' is hard-vetoed", call.name),
            }
        } else {
            GovernanceVerdict::Allow
        }
    }

    fn check_constraints(&self, call: &ToolCall) -> GovernanceVerdict {
        for c in &self.constraints {
            match c {
                GovernanceConstraint::Required { tool, path } if tool == &call.name => {
                    let missing = match json_path(&call.arguments, path) {
                        None | Some(serde_json::Value::Null) => true,
                        Some(serde_json::Value::String(s)) if s.is_empty() => true,
                        _ => false,
                    };
                    if missing {
                        return GovernanceVerdict::Deny {
                            stage: "constraint",
                            reason: format!(
                                "missing required argument '{path}' for '{}'",
                                call.name
                            ),
                        };
                    }
                }
                GovernanceConstraint::Enum { tool, path, values } if tool == &call.name => {
                    if let Some(val) = json_path(&call.arguments, path) {
                        if !values.contains(val) {
                            return GovernanceVerdict::Deny {
                                stage: "constraint",
                                reason: format!(
                                    "argument '{path}' value {val} not in allowed enum"
                                ),
                            };
                        }
                    }
                }
                GovernanceConstraint::Range {
                    tool,
                    path,
                    min,
                    max,
                } if tool == &call.name => {
                    if let Some(val) = json_path(&call.arguments, path) {
                        match val.as_f64() {
                            Some(n) if n >= *min && n <= *max => {}
                            _ => {
                                return GovernanceVerdict::Deny {
                                    stage: "constraint",
                                    reason: format!(
                                        "argument '{path}' must be within [{min}, {max}]"
                                    ),
                                };
                            }
                        }
                    }
                }
                GovernanceConstraint::PathPrefix {
                    tool,
                    path,
                    prefixes,
                } if tool == &call.name => {
                    if let Some(val) = json_path(&call.arguments, path) {
                        let ok = val
                            .as_str()
                            .is_some_and(|s| prefixes.iter().any(|p| s.starts_with(p)));
                        if !ok {
                            return GovernanceVerdict::Deny {
                                stage: "constraint",
                                reason: format!(
                                    "argument '{path}' must start with an allowed prefix"
                                ),
                            };
                        }
                    }
                }
                _ => {}
            }
        }
        GovernanceVerdict::Allow
    }

    fn check_rate_limit(&mut self, call: &ToolCall, now_ms: u64) -> GovernanceVerdict {
        let Some(limit) = self.rate_limits.get(&call.name) else {
            return GovernanceVerdict::Allow;
        };
        let window = self.rate_windows.entry(call.name.clone()).or_default();
        let cutoff = now_ms.saturating_sub(limit.window_ms);
        window.retain(|&ts| ts >= cutoff);
        if window.len() as u32 >= limit.max_calls {
            return GovernanceVerdict::RateLimited {
                reason: format!(
                    "rate limit exceeded for '{}' ({} calls / {}ms)",
                    call.name, limit.max_calls, limit.window_ms
                ),
            };
        }
        GovernanceVerdict::Allow
    }

    /// Evaluate a tool call across Constraint -> Permission -> Veto -> RateLimit.
    /// Monotonic severity fold: Deny > Defer > AutoOrDefer > RateLimited > Allow.
    /// Rate limit timestamps are recorded only when the call is admitted (Allow or AutoOrDefer).
    pub fn evaluate(&mut self, call: &ToolCall, now_ms: u64) -> GovernanceVerdict {
        let verdicts = [
            self.check_constraints(call),
            self.check_permission(call),
            self.check_veto(call),
            self.check_rate_limit(call, now_ms),
        ];

        let mut worst = GovernanceVerdict::Allow;
        for v in verdicts {
            if v.severity() > worst.severity() {
                worst = v;
            }
        }

        if matches!(
            worst,
            GovernanceVerdict::Allow | GovernanceVerdict::AutoOrDefer { .. }
        ) {
            if self.rate_limits.contains_key(&call.name) {
                self.rate_windows
                    .entry(call.name.clone())
                    .or_default()
                    .push(now_ms);
            }
        }

        worst
    }

    pub fn snapshot_rate_windows(&self) -> BTreeMap<String, Vec<u64>> {
        self.rate_windows.clone()
    }

    pub fn restore_rate_windows(&mut self, windows: BTreeMap<String, Vec<u64>>) {
        self.rate_windows = windows;
    }
}

// ── RepeatFuse ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepeatFuseSnapshot {
    pub last_signature: Option<String>,
    pub streak: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepeatFuseOutcome {
    Pass,
    DenyTurn { streak: u32, signature: String },
    TerminateNoProgress { streak: u32, signature: String },
}

#[derive(Debug, Clone)]
pub struct RepeatFuseState {
    config: RepeatFuseConfig,
    last_signature: Option<String>,
    streak: u32,
}

impl RepeatFuseState {
    pub fn new(config: RepeatFuseConfig) -> Self {
        Self {
            config,
            last_signature: None,
            streak: 0,
        }
    }

    pub fn restore(config: RepeatFuseConfig, snap: RepeatFuseSnapshot) -> Self {
        Self {
            config,
            last_signature: snap.last_signature,
            streak: snap.streak,
        }
    }

    pub fn snapshot(&self) -> RepeatFuseSnapshot {
        RepeatFuseSnapshot {
            last_signature: self.last_signature.clone(),
            streak: self.streak,
        }
    }

    /// Build a canonical turn signature. Exposed kernel meta-tools are excluded so
    /// legitimate `note` / `skill` / `memory_read` / `read_result` calls do not trip the fuse;
    /// unexposed tools (even with meta-tool names) ARE included.
    pub fn compute_signature(
        calls: &[ToolCall],
        exposed_tool_names: &BTreeSet<String>,
    ) -> Option<String> {
        let mut parts = Vec::new();
        for c in calls {
            let is_exposed_meta =
                voice::is_kernel_meta_tool(&c.name) && exposed_tool_names.contains(&c.name);
            if is_exposed_meta {
                continue;
            }
            let args_str = canonical_json(&c.arguments);
            parts.push(format!("{}({})", c.name, args_str));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("|"))
        }
    }

    pub fn observe_turn(
        &mut self,
        calls: &[ToolCall],
        exposed_tool_names: &BTreeSet<String>,
    ) -> RepeatFuseOutcome {
        if !self.config.enabled {
            return RepeatFuseOutcome::Pass;
        }
        let Some(sig) = Self::compute_signature(calls, exposed_tool_names) else {
            self.last_signature = None;
            self.streak = 0;
            return RepeatFuseOutcome::Pass;
        };

        if self.last_signature.as_ref() == Some(&sig) {
            self.streak = self.streak.saturating_add(1);
        } else {
            self.last_signature = Some(sig.clone());
            self.streak = 1;
        }

        if self.config.terminate_after > 0 && self.streak >= self.config.terminate_after {
            return RepeatFuseOutcome::TerminateNoProgress {
                streak: self.streak,
                signature: sig,
            };
        }
        if self.config.deny_after > 0 && self.streak >= self.config.deny_after {
            return RepeatFuseOutcome::DenyTurn {
                streak: self.streak,
                signature: sig,
            };
        }
        RepeatFuseOutcome::Pass
    }
}

/// Deterministic canonical JSON stringification (BTreeMap-sorted keys) for signatures.
fn canonical_json(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::Object(map) => {
            let sorted: BTreeMap<&str, String> = map
                .iter()
                .map(|(k, v)| (k.as_str(), canonical_json(v)))
                .collect();
            let inner: Vec<String> = sorted
                .into_iter()
                .map(|(k, v)| format!("{}:{v}", serde_json::to_string(k).unwrap_or_default()))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        serde_json::Value::Array(arr) => {
            let inner: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", inner.join(","))
        }
        _ => serde_json::to_string(val).unwrap_or_else(|_| "null".to_string()),
    }
}
