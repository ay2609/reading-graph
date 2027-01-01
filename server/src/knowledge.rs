//! What the owner knows (derived from item statuses) and the next-read ranking built on it. Formulas: docs/api.md.
use crate::db::canonical;
use crate::error::Result;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const DEFAULT_LEVEL: f64 = 0.25;

/// Rebuild `user_concept_knowledge` from scratch inside one transaction. Returns (known, partial) counts.
pub fn rebuild(conn: &mut Connection) -> Result<(i64, i64)> {
    let tx = conn.transaction()?;
    // concept -> (rank, level, via_item); rank 2 = known, 1 = partial. Higher wins; items go in id order so the lowest id wins ties.
    let mut best: BTreeMap<i64, (u8, i64)> = BTreeMap::new();
    {
        let mut st = tx.prepare(
            "SELECT u.item_id, u.status, ic.concept_id, ic.role FROM user_item_state u
             JOIN item_concepts ic ON ic.item_id = u.item_id
             WHERE u.status IN ('understood','read') ORDER BY u.item_id",
        )?;
        let rows: Vec<(i64, String, i64, String)> =
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<std::result::Result<_, _>>()?;
        for (item, status, concept, role) in rows {
            let rank = match (status.as_str(), role.as_str()) {
                ("understood", "introduces" | "assumes") => 2,
                ("understood", "uses") => 1,
                ("read", "introduces" | "assumes") => 1,
                _ => continue,
            };
            let concept = canonical(&tx, concept)?;
            let entry = best.entry(concept).or_insert((0, item));
            if rank > entry.0 {
                *entry = (rank, item);
            }
        }
    }
    tx.execute("DELETE FROM user_concept_knowledge", [])?;
    let (mut known, mut partial) = (0, 0);
    for (concept, (rank, via)) in &best {
        let level = if *rank == 2 { known += 1; "known" } else { partial += 1; "partial" };
        tx.execute("INSERT INTO user_concept_knowledge (concept_id, level, via_item) VALUES (?,?,?)", params![concept, level, via])?;
    }
    tx.commit()?;
    Ok((known, partial))
}

/// Mean rank_conceptual of `understood` items, 0.25 when there are none.
pub fn owner_level(conn: &Connection) -> Result<f64> {
    let l: Option<f64> = conn.query_row(
        "SELECT avg(i.rank_conceptual) FROM user_item_state u JOIN items i ON i.id=u.item_id WHERE u.status='understood' AND i.rank_conceptual IS NOT NULL",
        [],
        |r| r.get(0),
    )?;
    Ok(l.unwrap_or(DEFAULT_LEVEL))
}

struct Candidate {
    id: i64,
    title: String,
    year: Option<i64>,
    genre: Option<String>,
    rank_c: Option<f64>,
    rank_t: Option<f64>,
    status: String,
    assumes: Vec<i64>,
    /// (concept, salience), highest salience first
    introduces: Vec<(i64, f64)>,
}

fn k(level: Option<&str>) -> f64 {
    match level {
        Some("known") => 1.0,
        Some("partial") => 0.5,
        _ => 0.0,
    }
}

fn teach_label(rank_t: f64) -> &'static str {
    match rank_t {
        r if r >= 0.75 => "very teachable",
        r if r >= 0.5 => "teachable",
        r if r >= 0.25 => "moderately teachable",
        _ => "dense to learn from",
    }
}

pub fn next_read(conn: &Connection, limit: usize, subfield: Option<&str>) -> Result<Value> {
    let level = owner_level(conn)?;
    let mut know: HashMap<i64, String> = HashMap::new();
    for row in conn.prepare("SELECT concept_id, level FROM user_concept_knowledge")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))? {
        let (c, l): (i64, String) = row?;
        know.insert(c, l);
    }
    let names: HashMap<i64, String> = conn
        .prepare("SELECT id, name FROM concepts")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<std::result::Result<_, _>>()?;

    let mut cands: Vec<Candidate> = Vec::new();
    {
        let mut st = conn.prepare(
            "SELECT i.id, i.title, i.year, i.genre, i.rank_conceptual, i.rank_teachability, coalesce(u.status,'unread'),
                    (SELECT subfield FROM item_topics t WHERE t.item_id=i.id ORDER BY is_primary DESC, score DESC LIMIT 1)
             FROM items i LEFT JOIN user_item_state u ON u.item_id=i.id
             WHERE coalesce(u.status,'unread') IN ('unread','reading') ORDER BY i.id",
        )?;
        let rows = st.query_map([], |r| {
            Ok((Candidate {
                id: r.get(0)?, title: r.get(1)?, year: r.get(2)?, genre: r.get(3)?, rank_c: r.get(4)?, rank_t: r.get(5)?,
                status: r.get(6)?, assumes: vec![], introduces: vec![],
            }, r.get::<_, Option<String>>(7)?))
        })?;
        for row in rows {
            let (c, sub) = row?;
            if subfield.map_or(true, |want| sub.as_deref() == Some(want)) {
                cands.push(c);
            }
        }
    }
    for c in &mut cands {
        let mut st = conn.prepare("SELECT concept_id, role, coalesce(salience, 0.5) FROM item_concepts WHERE item_id=? AND role IN ('introduces','assumes') ORDER BY salience DESC, concept_id")?;
        let rows: Vec<(i64, String, f64)> = st.query_map([c.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<std::result::Result<_, _>>()?;
        let mut seen = BTreeSet::new();
        for (concept, role, sal) in rows {
            let concept = canonical(conn, concept)?;
            if !seen.insert((concept, role.clone())) {
                continue;
            }
            if role == "assumes" {
                c.assumes.push(concept);
            } else {
                c.introduces.push((concept, sal));
            }
        }
    }

    let mut covered: BTreeSet<i64> = know.keys().copied().collect();
    let mut remaining: Vec<&Candidate> = cands.iter().collect();
    let mut picks = Vec::new();
    while picks.len() < limit && !remaining.is_empty() {
        let mut best: Option<(f64, usize, [f64; 3])> = None; // (score, index, [readiness, novelty, fit])
        for (idx, c) in remaining.iter().enumerate() {
            let readiness = if c.assumes.is_empty() {
                1.0
            } else {
                c.assumes.iter().map(|a| k(know.get(a).map(String::as_str))).sum::<f64>() / c.assumes.len() as f64
            };
            let n_new = c.introduces.iter().filter(|(x, _)| !covered.contains(x)).count() as f64;
            let novelty = 1.0 - (-n_new / 3.0).exp();
            let fit = (-3.0 * (c.rank_c.unwrap_or(0.5) - (level + 0.3)).max(0.0)).exp();
            let teach = 0.3 + 0.7 * c.rank_t.unwrap_or(0.5);
            let score = teach * (0.2 + 0.8 * readiness) * novelty * fit;
            // remaining is in id order, so a strict > keeps the lower id on ties
            if score > 0.0 && best.map_or(true, |b| score > b.0) {
                best = Some((score, idx, [readiness, novelty, fit]));
            }
        }
        let Some((score, idx, [readiness, novelty, fit])) = best else { break };
        let c = remaining.remove(idx);

        let mut assumes: Vec<(i64, &'static str)> = c
            .assumes
            .iter()
            .map(|a| (*a, match know.get(a).map(String::as_str) { Some("known") => "known", Some("partial") => "partial", _ => "unknown" }))
            .collect();
        assumes.sort_by_key(|(_, l)| match *l { "known" => 0, "partial" => 1, _ => 2 }); // stable: salience order kept
        let new: Vec<i64> = c.introduces.iter().map(|(x, _)| *x).filter(|x| !covered.contains(x)).collect();
        let n_known = assumes.iter().filter(|(_, l)| *l == "known").count();
        let n_partial = assumes.iter().filter(|(_, l)| *l == "partial").count();
        let mut reason = if assumes.is_empty() {
            "It assumes nothing specific".to_string()
        } else {
            format!("You know {n_known} of {} concepts it assumes", assumes.len())
        };
        if n_partial > 0 {
            reason += &format!(" ({n_partial} partly)");
        }
        reason += &format!(" · introduces {} new · {}", new.len(), teach_label(c.rank_t.unwrap_or(0.5)));

        let name = |id: &i64| names.get(id).cloned().unwrap_or_default();
        picks.push(json!({
            "item": {"id": c.id, "title": c.title, "year": c.year, "genre": c.genre, "rank_conceptual": c.rank_c,
                     "rank_teachability": c.rank_t, "status": c.status},
            "score": score, "readiness": readiness, "novelty": novelty, "fit": fit,
            "why": {
                "assumes": assumes.iter().map(|(id, l)| json!({"id": id, "name": name(id), "level": l})).collect::<Vec<_>>(),
                "introduces": new.iter().take(5).map(|id| json!({"id": id, "name": name(id)})).collect::<Vec<_>>(),
                "reason": reason,
            },
        }));
        covered.extend(new);
        // concepts the pick introduces that were already covered stay covered; nothing else changes
    }
    Ok(json!({"level": level, "picks": picks}))
}
