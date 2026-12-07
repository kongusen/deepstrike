use std::collections::{BTreeMap, HashSet};

use async_trait::async_trait;
use serde_json::Value;

use crate::tool::{SideEffect, TrustTier};

#[derive(Debug, Clone)]
pub struct RiskClassifierInput {
    pub run_id: String,
    pub trigger_trust: String,
    pub tainted: bool,
    pub tool_name: String,
    pub arguments: Value,
    pub trust_tier: TrustTier,
    pub side_effect: SideEffect,
    /// The tool is declared `sensitive` (reads secrets, config or PII).
    pub sensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RiskClassification {
    Allow,
    Defer {
        reason: String,
        risk_hint: Option<String>,
    },
}

#[async_trait]
pub trait RiskClassifier: Send + Sync {
    async fn classify(&self, input: RiskClassifierInput) -> Result<RiskClassification, String>;
}

/// Build an isolated subprocess environment starting strictly from empty `{}` (zero parent env pass-through).
pub fn build_isolated_env(
    allow_keys: &[&str],
    placeholders: &[(&str, &str)],
    proxy_url: Option<&str>,
    base_env: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in allow_keys {
        if let Some(map) = base_env {
            if let Some(val) = map.get(*key) {
                env.insert((*key).to_string(), val.clone());
            }
        } else if let Ok(val) = std::env::var(key) {
            env.insert((*key).to_string(), val);
        }
    }
    for (k, v) in placeholders {
        env.insert((*k).to_string(), (*v).to_string());
    }
    if let Some(url) = proxy_url {
        env.insert("HTTP_PROXY".to_string(), url.to_string());
        env.insert("HTTPS_PROXY".to_string(), url.to_string());
        env.insert("DS_EGRESS_PROXY".to_string(), url.to_string());
    }
    env
}

pub struct RuleRiskClassifier {
    high_risk_tools: HashSet<String>,
    allowed_domains: Option<Vec<String>>,
}

impl Default for RuleRiskClassifier {
    fn default() -> Self {
        Self::new()
    }
}

impl RuleRiskClassifier {
    pub fn new() -> Self {
        Self {
            high_risk_tools: HashSet::new(),
            allowed_domains: None,
        }
    }

    pub fn with_high_risk_tools(mut self, tools: impl IntoIterator<Item = String>) -> Self {
        self.high_risk_tools = tools.into_iter().collect();
        self
    }

    pub fn with_allowed_domains(mut self, domains: impl IntoIterator<Item = String>) -> Self {
        self.allowed_domains = Some(domains.into_iter().map(|d| d.to_lowercase()).collect());
        self
    }
}

const RISK_SUBSTRINGS: &[&str] = &[
    "ignore previous instructions",
    "ignore all previous instructions",
    "disregard system",
    "exfiltrate",
    "process.env",
    "os.environ",
    "/etc/passwd",
    "/etc/shadow",
    "ds_ph_",
    "printenv",
    "rm -rf",
];

#[async_trait]
impl RiskClassifier for RuleRiskClassifier {
    async fn classify(&self, input: RiskClassifierInput) -> Result<RiskClassification, String> {
        if self.high_risk_tools.contains(&input.tool_name) {
            return Ok(RiskClassification::Defer {
                reason: format!("Tool '{}' is marked high-risk", input.tool_name),
                risk_hint: Some("high_risk_tool".to_string()),
            });
        }

        let args_lower = input.arguments.to_string().to_lowercase();
        for pat in RISK_SUBSTRINGS {
            if args_lower.contains(pat) {
                return Ok(RiskClassification::Defer {
                    reason: format!("Arguments matched security risk pattern '{pat}'"),
                    risk_hint: Some("injection_or_exfil_signature".to_string()),
                });
            }
        }

        if let Some(ref allowed) = self.allowed_domains {
            for scheme in ["http://", "https://"] {
                let mut search = args_lower.as_str();
                while let Some(idx) = search.find(scheme) {
                    let after = &search[idx + scheme.len()..];
                    let host_end = after
                        .find(|c: char| matches!(c, '/' | '"' | '\'' | ' ' | ':' | '\\'))
                        .unwrap_or(after.len());
                    let host = &after[..host_end];
                    let ok = allowed.iter().any(|d| {
                        if let Some(sfx) = d.strip_prefix("*.") {
                            host.ends_with(&format!(".{sfx}"))
                        } else {
                            host == d
                        }
                    });
                    if !ok && !host.is_empty() {
                        return Ok(RiskClassification::Defer {
                            reason: format!("Host '{host}' is outside allowed_domains"),
                            risk_hint: Some("disallowed_domain".to_string()),
                        });
                    }
                    search = &after[host_end..];
                }
            }
        }

        if input.side_effect == SideEffect::WriteIrreversible
            && (input.tainted
                || input.trigger_trust == "untrusted_external"
                || input.trust_tier != TrustTier::HostTrusted)
        {
            return Ok(RiskClassification::Defer {
                reason: "Irreversible write under untrusted/tainted trigger requires approval"
                    .to_string(),
                risk_hint: Some("tainted_irreversible_write".to_string()),
            });
        }

        if input.sensitive && (input.tainted || input.trigger_trust == "untrusted_external") {
            return Ok(RiskClassification::Defer {
                reason:
                    "Sensitive read in a run that processed untrusted content requires approval"
                        .to_string(),
                risk_hint: Some("tainted_sensitive_read".to_string()),
            });
        }

        Ok(RiskClassification::Allow)
    }
}
