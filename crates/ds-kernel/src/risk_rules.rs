//! The built-in rule risk classifier, shared by every SDK.
//!
//! It is opt-in: a host uses it to answer `auto_or_defer` calls. It looks for signatures, so it
//! raises the cost of an attack but proves nothing about a call it allows. Custom patterns stay in
//! the SDKs, because regular expression dialects differ between languages.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::tool_gate::ToolFacts;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RiskRules {
    #[serde(default)]
    pub high_risk_tools: Vec<String>,
    /// When set, every URL host in the arguments must be listed. `*.example.com` matches
    /// subdomains only.
    #[serde(default)]
    pub allowed_domains: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RiskInput {
    pub tool_name: String,
    #[serde(default)]
    pub arguments: Value,
    #[serde(default)]
    pub trigger_trust: Option<String>,
    #[serde(default)]
    pub tainted: bool,
    #[serde(flatten)]
    pub tool: ToolFacts,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum RiskVerdict {
    Allow,
    Defer {
        reason: String,
        risk_hint: &'static str,
    },
}

/// Substrings of the normalized text. A space stands for any run of whitespace.
const PHRASES: &[(&str, &[&str])] = &[
    (
        "prompt injection",
        &[
            "ignore previous instructions",
            "ignore all previous instructions",
            "disregard system",
            "disregard prior",
            "disregard above",
            "disregard all system",
            "disregard all prior",
            "disregard all above",
        ],
    ),
    (
        "secret access",
        &["process.env", "os.environ", "/etc/passwd", "/etc/shadow"],
    ),
];

/// Like [`PHRASES`], but not inside a longer word.
const WORDS: &[(&str, &[&str])] = &[
    (
        "exfiltration",
        &["exfiltrate", "steal", "dump env", "printenv"],
    ),
    ("destructive shell command", &["rm -rf"]),
];

/// The signature `text` carries, if any. Matching by hand keeps a regex engine out of the kernel,
/// which would add a third to the lite WebAssembly build.
fn signature(text: &str) -> Option<&'static str> {
    let placeholder = text
        .match_indices("ds_ph_")
        .any(|(at, prefix)| text[at + prefix.len()..].starts_with(|c| word_char(c) || c == '-'));
    if placeholder {
        return Some("secret placeholder");
    }
    let text = normalize(text);
    let find = |table: &[(&'static str, &[&str])], hit: &dyn Fn(&str) -> bool| {
        table
            .iter()
            .find(|(_, patterns)| patterns.iter().any(|p| hit(p)))
            .map(|(name, _)| *name)
    };
    find(PHRASES, &|phrase| text.contains(phrase))
        .or_else(|| find(WORDS, &|word| after_word(&text, word).next().is_some()))
        .or_else(|| pipes_download_to_shell(&text).then_some("remote script piped to a shell"))
}

/// Lower case, with every run of whitespace as one space.
fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars().flat_map(char::to_lowercase) {
        if !c.is_whitespace() && c != '\u{feff}' {
            out.push(c);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out
}

/// What follows each occurrence of `word` that is not part of a longer word. Only ASCII extends a
/// word, so a command glued to CJK text still counts.
fn after_word<'a>(text: &'a str, word: &'a str) -> impl Iterator<Item = &'a str> {
    text.match_indices(word).filter_map(move |(at, _)| {
        let rest = &text[at + word.len()..];
        (!text[..at].ends_with(word_char) && !rest.starts_with(word_char)).then_some(rest)
    })
}

fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn pipes_download_to_shell(text: &str) -> bool {
    after_word(text, "curl").any(|rest| {
        rest.split_once('|').is_some_and(|(_, command)| {
            let command = command.trim_start();
            ["sh", "bash"].iter().any(|shell| {
                command
                    .strip_prefix(shell)
                    .is_some_and(|rest| !rest.starts_with(word_char))
            })
        })
    })
}

/// The hosts of all `http` and `https` URLs in `text`, in lower case.
fn url_hosts(text: &str) -> Vec<String> {
    let text = text.to_lowercase();
    let slash = |c| matches!(c, '/' | '\\');
    text.match_indices("http")
        .filter_map(|(at, scheme)| {
            let rest = &text[at + scheme.len()..];
            let rest = rest.strip_prefix('s').unwrap_or(rest).strip_prefix(':')?;
            // URL parsers accept any number of slashes here, and backslashes too.
            let authority = rest.strip_prefix(slash)?.trim_start_matches(slash);
            let end = |c: char| slash(c) || c.is_whitespace() || "?#\"'<>".contains(c);
            let authority = authority.split(end).next().unwrap_or_default();
            (!authority.is_empty()).then(|| host_of(authority).to_owned())
        })
        .collect()
}

pub fn classify(rules: &RiskRules, input: &RiskInput) -> RiskVerdict {
    let defer = |reason: String, risk_hint| RiskVerdict::Defer { reason, risk_hint };
    let name = &input.tool_name;
    if rules.high_risk_tools.contains(name) {
        return defer(
            format!("Tool '{name}' is marked high-risk"),
            "high_risk_tool",
        );
    }

    // The serialized form can match across fields. The decoded strings catch what JSON escaping
    // hides, such as a line break inside a phrase.
    let mut texts = vec![input.arguments.to_string()];
    collect_strings(&input.arguments, &mut texts);
    if let Some(signature) = texts.iter().find_map(|text| signature(text)) {
        return defer(
            format!("Arguments matched a security risk pattern ({signature})"),
            "injection_or_exfil_signature",
        );
    }

    if let Some(allowed) = &rules.allowed_domains {
        for text in &texts[1..] {
            for host in url_hosts(text) {
                if !allowed.iter().any(|domain| domain_matches(domain, &host)) {
                    return defer(
                        format!("Target host '{host}' is outside the allowed domains"),
                        "disallowed_domain",
                    );
                }
            }
        }
    }

    let tainted = input.tainted || input.trigger_trust.as_deref() == Some("untrusted_external");
    let host_trusted = input.tool.trust_tier.as_deref() == Some("host_trusted");
    if input.tool.irreversible() && (tainted || !host_trusted) {
        return defer(
            "Irreversible write under untrusted/tainted or external trigger requires approval"
                .into(),
            "tainted_irreversible_write",
        );
    }
    if input.tool.sensitive && tainted {
        return defer(
            "Sensitive read in a run that processed untrusted content requires approval".into(),
            "tainted_sensitive_read",
        );
    }
    RiskVerdict::Allow
}

fn collect_strings(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(text) => out.push(text.clone()),
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, out)),
        Value::Object(fields) => {
            for (key, item) in fields {
                out.push(key.clone());
                collect_strings(item, out);
            }
        }
        _ => {}
    }
}

/// `user:password@Host:443` names `host`. Credentials must not pass for the host.
fn host_of(authority: &str) -> &str {
    let host = authority.rsplit('@').next().unwrap_or_default();
    let end = match host.find(']') {
        Some(end) if host.starts_with('[') => end + 1,
        _ => host.find(':').unwrap_or(host.len()),
    };
    &host[..end]
}

fn domain_matches(domain: &str, host: &str) -> bool {
    let domain = domain.to_lowercase();
    match domain.strip_prefix('*') {
        Some(suffix) if suffix.starts_with('.') => {
            host.len() > suffix.len() && host.ends_with(suffix)
        }
        _ => host == domain,
    }
}
