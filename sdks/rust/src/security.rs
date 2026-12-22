use std::collections::BTreeMap;

use async_trait::async_trait;
use ds_kernel::risk_rules::{self, RiskInput, RiskRules, RiskVerdict};
use serde_json::Value;

use crate::driver::tool_facts;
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
    rules: RiskRules,
}

impl Default for RuleRiskClassifier {
    fn default() -> Self {
        Self::new()
    }
}

impl RuleRiskClassifier {
    pub fn new() -> Self {
        Self {
            rules: RiskRules::default(),
        }
    }

    pub fn with_high_risk_tools(mut self, tools: impl IntoIterator<Item = String>) -> Self {
        self.rules.high_risk_tools = tools.into_iter().collect();
        self
    }

    pub fn with_allowed_domains(mut self, domains: impl IntoIterator<Item = String>) -> Self {
        self.rules.allowed_domains = Some(domains.into_iter().collect());
        self
    }
}

#[async_trait]
impl RiskClassifier for RuleRiskClassifier {
    async fn classify(&self, input: RiskClassifierInput) -> Result<RiskClassification, String> {
        let input = RiskInput {
            tool: tool_facts(input.trust_tier, input.side_effect, input.sensitive, false),
            tool_name: input.tool_name,
            arguments: input.arguments,
            trigger_trust: Some(input.trigger_trust),
            tainted: input.tainted,
        };
        Ok(match risk_rules::classify(&self.rules, &input) {
            RiskVerdict::Allow => RiskClassification::Allow,
            RiskVerdict::Defer { reason, risk_hint } => RiskClassification::Defer {
                reason,
                risk_hint: Some(risk_hint.into()),
            },
        })
    }
}
