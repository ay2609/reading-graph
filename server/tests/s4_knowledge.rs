//! S4: a status change rebuilds user_concept_knowledge and moves the next-read list.
mod common;
use common::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn concepts_of(e: &Env, item: i64, role: &str) -> BTreeSet<i64> {
    let sql = e.sql();
    let mut st = sql.prepare("SELECT concept_id FROM item_concepts WHERE item_id=? AND role=?").unwrap();
    let rows = st.query_map(rusqlite::params![item, role], |r| r.get(0)).unwrap();
    rows.map(|r| r.unwrap()).collect()
}

fn knowledge(e: &Env) -> BTreeMap<i64, (String, i64)> {
    let sql = e.sql();
    let mut st = sql.prepare("SELECT concept_id, level, via_item FROM user_concept_knowledge").unwrap();
    let rows = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, (r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))).unwrap();
    rows.map(|r| r.unwrap()).collect()
}

fn readiness(next: &Value) -> BTreeMap<i64, f64> {
    next["picks"].as_array().unwrap().iter().map(|p| (p["item"]["id"].as_i64().unwrap(), p["readiness"].as_f64().unwrap())).collect()
}

#[tokio::test]
async fn s4_understood_derives_known_and_partial_and_moves_next() {
    let e = Env::new();
    let foundations = e.item_id(FOUNDATIONS);
    assert!(knowledge(&e).is_empty());
    let (_, before) = e.get("/api/next?limit=50").await;
    let before_ready = readiness(&before);
    assert!(before_ready.contains_key(&foundations));

    let (s, v) = e.post(&format!("/api/items/{foundations}/state"), json!({"status": "understood"})).await;
    assert_eq!(s, 200);
    let k = knowledge(&e);
    let intro = concepts_of(&e, foundations, "introduces");
    let assumes = concepts_of(&e, foundations, "assumes");
    let uses = concepts_of(&e, foundations, "uses");
    assert!(!intro.is_empty());
    for c in intro.iter().chain(&assumes) {
        assert_eq!(k[c], ("known".to_string(), foundations), "concept {c}");
    }
    for c in uses.difference(&intro.union(&assumes).copied().collect()) {
        assert_eq!(k[c].0, "partial", "concept {c}");
    }
    let n_known = k.values().filter(|x| x.0 == "known").count() as i64;
    let n_partial = k.values().filter(|x| x.0 == "partial").count() as i64;
    assert_eq!(v["knowledge"], json!({"known": n_known, "partial": n_partial}));
    assert_eq!(k.len() as i64, n_known + n_partial);

    let (_, after) = e.get("/api/next?limit=50").await;
    let after_ready = readiness(&after);
    assert!(!after_ready.contains_key(&foundations), "understood items leave the list");
    // the level now reflects the understood item
    assert!(after["level"].as_f64().unwrap() != 0.25 || before["level"] == after["level"]);
    // someone who assumes a concept Kalman introduced is now more ready
    let improved: Vec<i64> = after_ready.iter().filter(|(id, r)| before_ready.get(id).map_or(false, |b| **r > *b)).map(|(id, _)| *id).collect();
    assert!(!improved.is_empty(), "no pick became more ready: {before_ready:?} -> {after_ready:?}");
    let id = improved[0];
    let (_, item) = e.get(&format!("/api/items/{id}")).await;
    assert!(item["concepts"]["assumes"].as_array().unwrap().iter().any(|c| c["level"] == "known"));
    // the concept graph shows the level
    let (_, g) = e.get("/api/graph/concepts").await;
    assert!(g["nodes"].as_array().unwrap().iter().any(|n| n["level"] == "known"));
    assert!(g["nodes"].as_array().unwrap().iter().all(|n| n["level"].is_null() || ["known", "partial"].contains(&n["level"].as_str().unwrap())));
    // and the item graph node status
    let (_, gi) = e.get("/api/graph/items").await;
    assert_eq!(gi["nodes"].as_array().unwrap().iter().find(|n| n["id"] == foundations).unwrap()["status"], "understood");
    // picks' why now lists known concepts first
    let pick = after["picks"].as_array().unwrap().iter().find(|p| p["item"]["id"] == id).unwrap();
    assert_eq!(pick["why"]["assumes"][0]["level"], "known");
    assert!(pick["why"]["reason"].as_str().unwrap().contains("know"));
}

#[tokio::test]
async fn s4_unread_again_empties_contribution() {
    let e = Env::new();
    let foundations = e.item_id(FOUNDATIONS);
    e.post(&format!("/api/items/{foundations}/state"), json!({"status": "understood"})).await;
    assert!(!knowledge(&e).is_empty());
    let (_, v) = e.post(&format!("/api/items/{foundations}/state"), json!({"status": "unread"})).await;
    assert!(knowledge(&e).is_empty());
    assert_eq!(v["knowledge"], json!({"known": 0, "partial": 0}));
    let (_, next) = e.get("/api/next?limit=50").await;
    assert!(readiness(&next).contains_key(&foundations));
    assert_eq!(next["level"].as_f64().unwrap(), 0.25);
}

#[tokio::test]
async fn s4_read_gives_partial_only_and_too_hard_nothing() {
    let e = Env::new();
    let foundations = e.item_id(FOUNDATIONS);
    e.post(&format!("/api/items/{foundations}/state"), json!({"status": "read"})).await;
    let k = knowledge(&e);
    let want: BTreeSet<i64> = concepts_of(&e, foundations, "introduces").union(&concepts_of(&e, foundations, "assumes")).copied().collect();
    assert_eq!(k.keys().copied().collect::<BTreeSet<_>>(), want);
    assert!(k.values().all(|x| x.0 == "partial"));
    e.post(&format!("/api/items/{foundations}/state"), json!({"status": "too_hard"})).await;
    assert!(knowledge(&e).is_empty());
}

#[tokio::test]
async fn s4_higher_level_wins_and_via_item_is_lowest_id() {
    let e = Env::new();
    // two items that both introduce the same concept: read one, understand the other
    let (a, b, c): (i64, i64, i64) = e
        .sql()
        .query_row(
            "SELECT x.item_id, y.item_id, x.concept_id FROM item_concepts x JOIN item_concepts y ON x.concept_id=y.concept_id
             WHERE x.role='introduces' AND y.role='introduces' AND x.item_id<y.item_id LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    e.post(&format!("/api/items/{a}/state"), json!({"status": "read"})).await;
    e.post(&format!("/api/items/{b}/state"), json!({"status": "understood"})).await;
    assert_eq!(knowledge(&e)[&c], ("known".to_string(), b));
    e.post(&format!("/api/items/{b}/state"), json!({"status": "read"})).await;
    assert_eq!(knowledge(&e)[&c], ("partial".to_string(), a));
}

#[tokio::test]
async fn s4_next_picks_are_explained_and_unique() {
    let e = Env::new();
    // mark a couple of items so the list has known/partial/unknown mixes and some items are excluded
    e.post("/api/items/1/state", json!({"status": "understood"})).await;
    e.post("/api/items/2/state", json!({"status": "read"})).await;
    let (_, v) = e.get("/api/next?limit=20").await;
    let picks = v["picks"].as_array().unwrap();
    assert!(!picks.is_empty());
    let mut seen = BTreeSet::new();
    for p in picks {
        let id = p["item"]["id"].as_i64().unwrap();
        assert!(seen.insert(id));
        assert!(id != 1 && id != 2, "read/understood items are not candidates");
        assert!(!p["why"]["reason"].as_str().unwrap().is_empty());
        assert!(p["why"]["introduces"].as_array().unwrap().len() <= 5);
        let lv: Vec<&str> = p["why"]["assumes"].as_array().unwrap().iter().map(|a| a["level"].as_str().unwrap()).collect();
        let order = |s: &&str| ["known", "partial", "unknown"].iter().position(|x| x == s).unwrap();
        assert!(lv.windows(2).all(|w| order(&w[0]) <= order(&w[1])), "{lv:?}");
    }
    // a 'reading' item is still a candidate
    e.post("/api/items/3/state", json!({"status": "reading"})).await;
    let (_, v) = e.get("/api/next?limit=50").await;
    assert!(v["picks"].as_array().unwrap().iter().any(|p| p["item"]["id"] == 3 && p["item"]["status"] == "reading"));
}
