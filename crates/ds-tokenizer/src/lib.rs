//! # DeepStrike Tokenizer (`ds-tokenizer`)
//!
//! Deterministic multi-backend token counting and UTF-8 safe budget truncation.

use std::sync::OnceLock;

#[cfg(any(feature = "cl100k", feature = "o200k"))]
use tiktoken_rs::CoreBPE;

/// Supported tokenizer backends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenizerBackend {
    /// `cl100k_base` (GPT-4 / general v0.3 default kernel counter)
    #[cfg(feature = "cl100k")]
    Cl100k,
    /// `o200k_base` (opt-in GPT-4o family BPE table)
    #[cfg(feature = "o200k")]
    O200k,
    /// Zero-table deterministic heuristic counter (~4 ASCII chars/token, ~1.5 non-ASCII chars/token)
    Heuristic,
}

enum Engine {
    #[cfg(any(feature = "cl100k", feature = "o200k"))]
    Bpe(CoreBPE),
    Heuristic,
}

/// Token counter with cached BPE or heuristic backend.
pub struct Tokenizer {
    engine: Engine,
}

impl Tokenizer {
    pub fn new(backend: TokenizerBackend) -> Self {
        let engine = match backend {
            #[cfg(feature = "cl100k")]
            TokenizerBackend::Cl100k => {
                Engine::Bpe(tiktoken_rs::cl100k_base().expect("failed to load cl100k_base"))
            }
            #[cfg(feature = "o200k")]
            TokenizerBackend::O200k => {
                Engine::Bpe(tiktoken_rs::o200k_base().expect("failed to load o200k_base"))
            }
            TokenizerBackend::Heuristic => Engine::Heuristic,
        };
        Self { engine }
    }

    /// Count tokens in text deterministically.
    pub fn count(&self, text: &str) -> u32 {
        match &self.engine {
            #[cfg(any(feature = "cl100k", feature = "o200k"))]
            Engine::Bpe(bpe) => bpe.encode_ordinary(text).len() as u32,
            Engine::Heuristic => heuristic_count(text),
        }
    }

    /// Count tokens for multiple texts.
    pub fn count_batch(&self, texts: &[&str]) -> Vec<u32> {
        texts.iter().map(|t| self.count(t)).collect()
    }

    /// Truncate text to fit within `max_tokens`, always landing on a valid UTF-8 boundary
    /// and never collapsing split multi-byte characters to an empty string when at least one fits.
    pub fn truncate<'a>(&self, text: &'a str, max_tokens: u32) -> &'a str {
        if max_tokens == 0 || text.is_empty() {
            return "";
        }
        if self.count(text) <= max_tokens {
            return text;
        }

        let boundaries: Vec<usize> = text
            .char_indices()
            .map(|(i, _)| i)
            .chain(std::iter::once(text.len()))
            .collect();

        let mut low = 0usize;
        let mut high = boundaries.len() - 1;
        let mut best = 0usize;

        while low <= high {
            let mid = low + (high - low) / 2;
            let byte_end = boundaries[mid];
            if self.count(&text[..byte_end]) <= max_tokens {
                best = byte_end;
                low = mid + 1;
            } else if mid == 0 {
                break;
            } else {
                high = mid - 1;
            }
        }

        &text[..best]
    }
}

fn heuristic_count(text: &str) -> u32 {
    if text.is_empty() {
        return 0;
    }
    // 1 token ~ 4 ASCII chars (weight 3/12 per char) or ~1.5 non-ASCII/CJK chars (weight 8/12 per char).
    let mut twelfths: u64 = 0;
    for ch in text.chars() {
        twelfths += if ch.is_ascii() { 3 } else { 8 };
    }
    ((twelfths + 11) / 12).max(1) as u32
}

static DEFAULT_TOKENIZER: OnceLock<Tokenizer> = OnceLock::new();

/// Quick helper: count tokens using a process-wide cached default tokenizer singleton.
pub fn count_tokens(text: &str) -> u32 {
    let tok = DEFAULT_TOKENIZER.get_or_init(|| {
        #[cfg(feature = "cl100k")]
        {
            Tokenizer::new(TokenizerBackend::Cl100k)
        }
        #[cfg(not(feature = "cl100k"))]
        {
            Tokenizer::new(TokenizerBackend::Heuristic)
        }
    });
    tok.count(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_tokens() {
        let count = count_tokens("Hello, world!");
        assert!(count > 0);
        assert!(count < 10);
    }

    #[test]
    fn truncate_respects_budget() {
        #[cfg(feature = "cl100k")]
        let t = Tokenizer::new(TokenizerBackend::Cl100k);
        #[cfg(not(feature = "cl100k"))]
        let t = Tokenizer::new(TokenizerBackend::Heuristic);

        let text = "The quick brown fox jumps over the lazy dog. ".repeat(100);
        let truncated = t.truncate(&text, 10);
        assert!(t.count(truncated) <= 10);
        assert!(!truncated.is_empty());
    }

    #[test]
    fn truncate_cjk_and_emoji_never_corrupts_or_empties() {
        #[cfg(feature = "cl100k")]
        let t = Tokenizer::new(TokenizerBackend::Cl100k);
        #[cfg(not(feature = "cl100k"))]
        let t = Tokenizer::new(TokenizerBackend::Heuristic);

        let mixed = "你好世界🚀测试多字节截断边界🔥DeepStrike微内核";
        for budget in [2, 3, 5, 10] {
            let prefix = t.truncate(mixed, budget);
            assert!(
                !prefix.is_empty(),
                "truncated prefix unexpectedly empty at budget {budget}"
            );
            assert!(t.count(prefix) <= budget);
            assert!(mixed.starts_with(prefix));
        }
        assert_eq!(t.truncate(mixed, 0), "");
    }

    #[test]
    fn count_tokens_uses_cached_singleton() {
        let first = count_tokens("Deterministic singleton caching check.");
        let second = count_tokens("Deterministic singleton caching check.");
        assert_eq!(first, second);
        assert!(first > 0);
    }

    #[test]
    fn heuristic_backend_works() {
        let t = Tokenizer::new(TokenizerBackend::Heuristic);
        assert_eq!(t.count(""), 0);
        assert!(t.count("hello world") > 0);
        let cjk = "中文测试文本";
        assert!(t.count(cjk) >= 3);
        let trunc = t.truncate(cjk, 2);
        assert!(!trunc.is_empty() && t.count(trunc) <= 2);
    }

    #[cfg(feature = "o200k")]
    #[test]
    fn o200k_opt_in_backend_works() {
        let t = Tokenizer::new(TokenizerBackend::O200k);
        assert!(t.count("Hello, DeepStrike v0.3!") > 0);
    }

    #[test]
    fn batch_counting() {
        let t = Tokenizer::new(TokenizerBackend::Heuristic);
        let counts = t.count_batch(&["hello", "world", "foo bar baz"]);
        assert_eq!(counts.len(), 3);
        assert!(counts.iter().all(|&c| c > 0));
    }
}
