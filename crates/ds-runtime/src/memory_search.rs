//! Keyword search over one agent's memory, shared by every store so that they rank alike.
//! Chinese, Japanese and Korean text has no reliable word breaks, so it is matched by pairs of
//! neighbouring characters. A document needs to match only part of the query.

use std::borrow::Cow;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::MemoryDocument;

const MAX_TERMS: usize = 64;
/// A document that scores below this share of the best one matched only by accident.
const MIN_SHARE_OF_BEST: f64 = 0.2;
const SNIPPET_BYTES: usize = 400;

#[derive(Debug, Deserialize)]
pub struct SearchDoc<'a> {
    #[serde(borrow)]
    pub name: Cow<'a, str>,
    #[serde(borrow, default)]
    pub summary: Cow<'a, str>,
    #[serde(borrow, default)]
    pub body_markdown: Cow<'a, str>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub updated_at_ms: u64,
}

impl<'a> From<&'a MemoryDocument> for SearchDoc<'a> {
    fn from(doc: &'a MemoryDocument) -> Self {
        Self {
            name: doc.name.as_str().into(),
            summary: doc.summary.as_str().into(),
            body_markdown: doc.body_markdown.as_str().into(),
            pinned: doc.pinned,
            updated_at_ms: doc.updated_at_ms,
        }
    }
}

/// Lowercase one character to one character, so positions stay comparable with the original.
fn fold(text: &str) -> String {
    text.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}

fn unspaced(c: char) -> bool {
    matches!(c,
        '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7af}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}')
}

/// Keeps `biz_date`, `07:30` and `v1.2` whole.
fn joins(c: char) -> bool {
    matches!(c, '_' | '-' | '.' | ':')
}

fn terms(folded: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |term: String| {
        if !term.is_empty() && out.len() < MAX_TERMS && !out.contains(&term) {
            out.push(term);
        }
    };
    let chars: Vec<char> = folded.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let start = i;
        if unspaced(chars[i]) {
            while i < chars.len() && unspaced(chars[i]) {
                i += 1;
            }
            let run = &chars[start..i];
            if run.len() == 1 {
                add(run[0].into());
            }
            for pair in run.windows(2) {
                add(pair.iter().collect());
            }
        } else if chars[i].is_alphanumeric() {
            while i < chars.len()
                && !unspaced(chars[i])
                && (chars[i].is_alphanumeric() || joins(chars[i]))
            {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let word = word.trim_end_matches(joins);
            add(word.into());
            if word.contains(joins) {
                for part in word.split(joins) {
                    if part.len() >= 3 && part.chars().any(char::is_alphabetic) {
                        add(part.into());
                    }
                }
            }
        } else {
            i += 1;
        }
    }
    out
}

/// Byte offsets of a term. A single letter or digit only counts as a word of its own.
fn occurrences<'t>(folded: &'t str, term: &'t str) -> impl Iterator<Item = usize> + 't {
    let mut chars = term.chars();
    let lone = chars
        .next()
        .is_some_and(|c| chars.next().is_none() && c.is_alphanumeric() && !unspaced(c));
    let word = |c: char| c.is_alphanumeric() && !unspaced(c) || c == '_';
    folded
        .match_indices(term)
        .map(|(at, _)| at)
        .filter(move |&at| {
            !lone
                || !folded[..at].chars().next_back().is_some_and(word)
                    && !folded[at + term.len()..].chars().next().is_some_and(word)
        })
}

/// Positions in `docs` of the best matches, best first. An empty query lists the pinned and most
/// recent documents. A query of punctuation only is matched literally.
pub fn rank(docs: &[SearchDoc<'_>], query: &str, top_k: usize) -> Vec<usize> {
    let query = fold(query.trim());
    let mut wanted = terms(&query);
    if wanted.is_empty() && !query.is_empty() {
        wanted.push(query);
    }
    let mut found = vec![0u32; wanted.len()];
    let matched: Vec<Vec<usize>> = docs
        .iter()
        .map(|doc| {
            let text = fold(&format!(
                "{}\n{}\n{}",
                doc.name, doc.summary, doc.body_markdown
            ));
            let hits: Vec<usize> = (0..wanted.len())
                .filter(|&t| occurrences(&text, &wanted[t]).next().is_some())
                .collect();
            for &t in &hits {
                found[t] += 1;
            }
            hits
        })
        .collect();
    // A term that most documents contain says little about any of them.
    let score = |hits: &[usize]| -> f64 {
        hits.iter()
            .map(|&t| (1.0 + docs.len() as f64 / f64::from(found[t])).ln())
            .sum()
    };
    let mut ranked: Vec<(usize, f64)> = matched
        .iter()
        .enumerate()
        .filter(|(_, hits)| wanted.is_empty() || !hits.is_empty())
        .map(|(i, hits)| (i, score(hits)))
        .collect();
    let best = ranked.iter().fold(0.0, |best: f64, (_, s)| best.max(*s));
    ranked.retain(|(_, s)| *s >= best * MIN_SHARE_OF_BEST);
    ranked.sort_by(|(a, x), (b, y)| {
        let (a, b) = (&docs[*a], &docs[*b]);
        y.total_cmp(x)
            .then(b.pinned.cmp(&a.pinned))
            .then(b.updated_at_ms.cmp(&a.updated_at_ms))
            .then(a.name.cmp(&b.name))
    });
    ranked.into_iter().take(top_k).map(|(i, _)| i).collect()
}

/// Search documents a store has loaded.
pub fn search(docs: Vec<MemoryDocument>, query: &str, top_k: usize) -> Vec<MemoryDocument> {
    let order = {
        let view: Vec<SearchDoc<'_>> = docs.iter().map(SearchDoc::from).collect();
        rank(&view, query, top_k)
    };
    let mut docs: Vec<Option<MemoryDocument>> = docs.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| docs[i].take()).collect()
}

/// The part of the body that covers the most query terms.
fn snippet(body: &str, wanted: &[String]) -> (String, bool) {
    if body.len() <= SNIPPET_BYTES {
        return (body.into(), false);
    }
    let folded = fold(body);
    let mut at: Vec<(usize, usize)> = wanted
        .iter()
        .enumerate()
        .flat_map(|(t, term)| occurrences(&folded, term).map(move |pos| (pos, t)))
        .collect();
    at.sort_unstable();
    // Slide over the occurrences, counting the distinct terms inside the window.
    let (mut counts, mut distinct) = (vec![0u32; wanted.len()], 0);
    let (mut left, mut best, mut best_start) = (0, 0, 0);
    for &(pos, t) in &at {
        counts[t] += 1;
        distinct += usize::from(counts[t] == 1);
        while at[left].0 + SNIPPET_BYTES * 3 / 4 < pos {
            counts[at[left].1] -= 1;
            distinct -= usize::from(counts[at[left].1] == 0);
            left += 1;
        }
        if distinct > best {
            (best, best_start) = (distinct, at[left].0);
        }
    }
    let first = folded[..best_start].chars().count().saturating_sub(16);
    let mut size = 0;
    let text: String = body
        .chars()
        .skip(first)
        .take_while(|c| {
            size += c.len_utf8();
            size <= SNIPPET_BYTES
        })
        .collect();
    let more = body.chars().count() > first + text.chars().count();
    let (lead, tail) = (
        if first > 0 { "…" } else { "" },
        if more { "…" } else { "" },
    );
    (format!("{lead}{text}{tail}"), true)
}

#[derive(Debug, Deserialize)]
pub struct Hit {
    pub id: String,
    #[serde(default)]
    pub slot: String,
    pub name: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub body_markdown: String,
}

impl From<MemoryDocument> for Hit {
    fn from(doc: MemoryDocument) -> Self {
        Self {
            id: doc.id,
            slot: doc.slot.as_str().into(),
            name: doc.name,
            summary: doc.summary,
            body_markdown: doc.body_markdown,
        }
    }
}

/// What the model sees of a search: an excerpt of each hit, so that long records do not crowd out
/// the others.
pub fn model_view(hits: impl IntoIterator<Item = Hit>, query: &str) -> String {
    let wanted = terms(&fold(query));
    let mut partial = false;
    let hits: Vec<Value> = hits
        .into_iter()
        .map(|hit| {
            let (text, cut) = snippet(&hit.body_markdown, &wanted);
            partial |= cut;
            json!({
                "record_id": hit.id, "name": hit.name, "kind": hit.slot, "summary": hit.summary,
                (if cut { "excerpt" } else { "content" }): text,
            })
        })
        .collect();
    let mut view = json!({ "hits": hits });
    if partial {
        view["note"] = "An excerpt is part of a record. Call memory_read with its record_id to read it in full.".into();
    }
    view.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc<'a>(name: &'a str, body: &'a str, updated_at_ms: u64) -> SearchDoc<'a> {
        SearchDoc {
            name: name.into(),
            summary: "".into(),
            body_markdown: body.into(),
            pinned: false,
            updated_at_ms,
        }
    }

    fn names<'a>(docs: &'a [SearchDoc<'a>], query: &str) -> Vec<&'a str> {
        rank(docs, query, 20)
            .into_iter()
            .map(|i| docs[i].name.as_ref())
            .collect()
    }

    /// 43 records written by a model in a fictional project, with hand-written queries.
    #[test]
    fn finds_labelled_records_in_a_chinese_corpus() {
        #[derive(Deserialize)]
        struct Case {
            query: String,
            relevant: Vec<String>,
        }
        #[derive(Deserialize)]
        struct Corpus<'a> {
            #[serde(borrow)]
            documents: Vec<SearchDoc<'a>>,
            queries: Vec<Case>,
            unrelated: Vec<String>,
        }
        let corpus: Corpus<'_> =
            serde_json::from_str(include_str!("../../../fixtures/memory_search_cases.json"))
                .unwrap();
        let mut recall = 0.0;
        for case in &corpus.queries {
            let top: Vec<_> = rank(&corpus.documents, &case.query, 5)
                .into_iter()
                .map(|i| corpus.documents[i].name.to_string())
                .collect();
            let good = top.iter().filter(|n| case.relevant.contains(n)).count();
            assert!(good > 0, "{}: {top:?}", case.query);
            recall += good as f64 / case.relevant.len().min(5) as f64;
        }
        recall /= corpus.queries.len() as f64;
        println!("recall@5 = {recall:.3}");
        assert!(recall >= 0.8, "recall@5 fell to {recall:.2}");
        for query in &corpus.unrelated {
            assert!(names(&corpus.documents, query).is_empty(), "{query}");
        }
    }

    #[test]
    fn matches_words_pairs_and_literal_punctuation() {
        let docs = [
            doc("late", "上游数据晚到", 1),
            doc("deploy", "DEPLOY friday, biz_date is UTC", 2),
            doc("percent", "discount of 100%", 3),
            doc("shop-b", "B 店营业到两点", 4),
        ];
        assert_eq!(names(&docs, "上游晚到"), ["late"]);
        assert_eq!(names(&docs, "上游 晚到 延迟"), ["late"]);
        assert_eq!(names(&docs, "Deploys? deploy"), ["deploy"]);
        assert_eq!(names(&docs, "business_date"), ["deploy"]);
        assert_eq!(names(&docs, "%"), ["percent"]);
        assert!(names(&docs, "_x_%%").is_empty());
        // A lone letter is a word, not any word that contains it.
        assert_eq!(names(&docs, "B"), ["shop-b"]);
        assert_eq!(names(&docs, " "), ["shop-b", "percent", "deploy", "late"]);
        assert!(rank(&docs, "", 0).is_empty());
        assert!(rank(&[], "x", 5).is_empty());
    }

    #[test]
    fn excerpts_show_the_match_and_stay_small() {
        let hit = |body: String| Hit {
            id: "active_tasks-x".into(),
            slot: "active_tasks".into(),
            name: "x".into(),
            summary: "s".into(),
            body_markdown: body,
        };
        let long = format!("{}İ上游批次晚到{}", "前".repeat(5_000), "后".repeat(5_000));
        let view: Value = serde_json::from_str(&model_view([hit(long)], "上游 晚到")).unwrap();
        let text = view["hits"][0]["excerpt"].as_str().unwrap();
        assert!(text.contains("上游批次晚到") && text.starts_with('…') && text.ends_with('…'));
        assert!(text.len() <= SNIPPET_BYTES + 6);
        assert_eq!(view["hits"][0]["record_id"], "active_tasks-x");
        assert!(view["note"].as_str().unwrap().contains("record_id"));

        let short: Value =
            serde_json::from_str(&model_view([hit("all of it".into())], "zzz")).unwrap();
        assert_eq!(short["hits"][0]["content"], "all of it");
        assert!(short.get("note").is_none());
        assert_eq!(model_view([], "x"), r#"{"hits":[]}"#);
    }
}
