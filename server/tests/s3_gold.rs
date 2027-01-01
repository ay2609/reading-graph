//! S3: every POST writes its gold row (checked with direct SQL), and the graph / review queue react.
mod common;
use axum::http::StatusCode;
use common::*;
use serde_json::{json, Value};

/// First review-queue entry of a kind, preferring the given `current` state.
async fn queue_entry(e: &Env, kind: &str, prefer: &str) -> Value {
    let (_, q) = e.get("/api/review-queue").await;
    let of_kind: Vec<&Value> = q["items"].as_array().unwrap().iter().filter(|i| i["kind"] == kind).collect();
    of_kind.iter().find(|i| i["current"] == prefer).or(of_kind.first()).map(|v| (*v).clone()).expect("queue entry")
}

fn final_row(e: &Env, s: i64, d: i64) -> Option<(f64, String, i64)> {
    e.sql()
        .query_row("SELECT confidence, sources, flagged FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [s, d], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .ok()
}

#[tokio::test]
async fn s3_prereq_correct_writes_gold_and_updates_graph_and_queue() {
    let e = Env::new();
    let it = queue_entry(&e, "prereq", "flagged").await;
    assert_eq!(it["current"], "flagged", "fixture should hold a flagged disagreement");
    let (a, b) = (it["a"]["id"].as_i64().unwrap(), it["b"]["id"].as_i64().unwrap());
    assert!(it["owner"].is_null());
    let (_, g) = e.get("/api/graph/concepts").await;
    let edge = |g: &Value| g["edges"].as_array().unwrap().iter().find(|x| x["src"] == a && x["dst"] == b).cloned();
    assert_eq!(edge(&g).unwrap()["flagged"], true);

    let (s, v) = e.post("/api/judgements/prereq", json!({"src_id": a, "dst_id": b, "correct": true})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["applied"], true);

    let (conf, verified): (f64, i64) = e
        .sql()
        .query_row("SELECT confidence, verified FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human'", [a, b], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!((conf, verified), (0.99, 1));
    let (fc, sources, flagged) = final_row(&e, a, b).unwrap();
    assert!(fc >= 0.99 && sources.split(',').any(|s| s == "human") && flagged == 0);

    let (_, q) = e.get("/api/review-queue").await;
    let after = q["items"].as_array().unwrap().iter().find(|i| i["kind"] == "prereq" && i["a"]["id"] == a && i["b"]["id"] == b).unwrap();
    assert_eq!(after["owner"], true);
    assert_eq!(after["current"], "solid");
    // decided entries sink below the undecided ones
    let owners: Vec<bool> = q["items"].as_array().unwrap().iter().map(|i| !i["owner"].is_null()).collect();
    assert!(owners.windows(2).all(|w| w[0] <= w[1]), "undecided first: {owners:?}");
    let (_, g) = e.get("/api/graph/concepts").await;
    assert_eq!(edge(&g).unwrap()["flagged"], false);
}

#[tokio::test]
async fn s3_prereq_wrong_writes_zero_row_and_deletes_final_edge() {
    let e = Env::new();
    let (a, b): (i64, i64) = e.sql().query_row("SELECT src_id, dst_id FROM concept_prereq_final LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    let (s, v) = e.post("/api/judgements/prereq", json!({"src_id": a, "dst_id": b, "correct": false})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["applied"], true);
    let (conf, verified): (f64, i64) = e
        .sql()
        .query_row("SELECT confidence, verified FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human'", [a, b], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!((conf, verified), (0.0, 1));
    assert!(final_row(&e, a, b).is_none());
    let (_, g) = e.get("/api/graph/concepts").await;
    assert!(!g["edges"].as_array().unwrap().iter().any(|x| x["src"] == a && x["dst"] == b));
    // changing your mind replaces the same gold row
    e.post("/api/judgements/prereq", json!({"src_id": a, "dst_id": b, "correct": true})).await;
    let n: i64 = e.sql().query_row("SELECT count(*) FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human'", [a, b], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    assert!(final_row(&e, a, b).is_some());
}

#[tokio::test]
async fn s3_prereq_that_would_make_a_cycle_keeps_gold_but_not_applied() {
    let e = Env::new();
    // a -> b -> c exists; judging c -> a "correct" would close a cycle
    let (a, c): (i64, i64) = e
        .sql()
        .query_row(
            "SELECT f1.src_id, f2.dst_id FROM concept_prereq_final f1 JOIN concept_prereq_final f2 ON f1.dst_id=f2.src_id
             WHERE f1.src_id != f2.dst_id LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let (s, v) = e.post("/api/judgements/prereq", json!({"src_id": c, "dst_id": a, "correct": true})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["applied"], false);
    let n: i64 = e.sql().query_row("SELECT count(*) FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human' AND confidence=0.99", [c, a], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    assert!(final_row(&e, c, a).is_none());
}

#[tokio::test]
async fn s3_prereq_accepts_merged_concept_ids_and_stores_canonical() {
    let e = Env::new();
    let (merged, canon): (i64, i64) = e
        .sql()
        .query_row(
            "SELECT m.id, m.canonical_id FROM concepts m WHERE m.canonical_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM concept_prereq_final WHERE src_id=m.canonical_id OR dst_id=m.canonical_id) LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .or_else(|_| {
            e.sql().query_row("SELECT id, canonical_id FROM concepts WHERE canonical_id IS NOT NULL LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
        })
        .unwrap();
    let other: i64 = e.sql().query_row("SELECT id FROM concepts WHERE canonical_id IS NULL AND id != ? LIMIT 1", [canon], |r| r.get(0)).unwrap();
    let (s, _) = e.post("/api/judgements/prereq", json!({"src_id": merged, "dst_id": other, "correct": false})).await;
    assert_eq!(s, StatusCode::OK);
    let n: i64 = e.sql().query_row("SELECT count(*) FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human'", [canon, other], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

#[tokio::test]
async fn s3_merge_writes_gold_merges_owner_and_queue_shows_it() {
    let e = Env::new();
    let it = queue_entry(&e, "merge", "merged").await;
    let (a, b) = (it["a"]["id"].as_i64().unwrap(), it["b"]["id"].as_i64().unwrap());
    let (s, _) = e.post("/api/judgements/merge", json!({"a_id": a, "b_id": b, "same": false})).await;
    assert_eq!(s, StatusCode::OK);
    let (same, source): (i64, String) =
        e.sql().query_row("SELECT same, source FROM gold_merges WHERE a_id=? AND b_id=?", [a, b], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((same, source.as_str()), (0, "owner"));
    let (_, q) = e.get("/api/review-queue").await;
    let after = q["items"].as_array().unwrap().iter().find(|i| i["kind"] == "merge" && i["a"]["id"] == a && i["b"]["id"] == b).unwrap();
    assert_eq!(after["owner"], false);
    // flipping the answer upserts
    e.post("/api/judgements/merge", json!({"a_id": a, "b_id": b, "same": true})).await;
    let n: i64 = e.sql().query_row("SELECT count(*) FROM gold_merges WHERE a_id=? AND b_id=?", [a, b], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
    let same: i64 = e.sql().query_row("SELECT same FROM gold_merges WHERE a_id=? AND b_id=?", [a, b], |r| r.get(0)).unwrap();
    assert_eq!(same, 1);
}

#[tokio::test]
async fn s3_pair_writes_item_pair_judgements_owner() {
    let e = Env::new();
    let (_, v) = e.post("/api/judgements/pair", json!({"axis": "teachability", "a_id": 1, "b_id": 2, "winner_id": 1})).await;
    let id = v["id"].as_i64().unwrap();
    let (axis, a, b, w, src): (String, i64, i64, Option<i64>, String) = e
        .sql()
        .query_row("SELECT axis, a_id, b_id, winner_id, source FROM item_pair_judgements WHERE id=?", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
        })
        .unwrap();
    assert_eq!((axis.as_str(), a, b, w, src.as_str()), ("teachability", 1, 2, Some(1), "owner"));
    let (_, v) = e.post("/api/judgements/pair", json!({"axis": "teachability", "a_id": 1, "b_id": 2, "winner_id": null})).await;
    let w: Option<i64> = e.sql().query_row("SELECT winner_id FROM item_pair_judgements WHERE id=?", [v["id"].as_i64().unwrap()], |r| r.get(0)).unwrap();
    assert_eq!(w, None);
}

#[tokio::test]
async fn s3_override_writes_user_item_state_columns() {
    let e = Env::new();
    for (axis, col, val) in [
        ("diff_conceptual", "override_diff_conceptual", 4),
        ("diff_linguistic", "override_diff_linguistic", 2),
        ("teachability", "override_teachability", 5),
        ("research_orientation", "override_research_orientation", 1),
    ] {
        let (s, _) = e.post("/api/items/1/override", json!({"axis": axis, "value": val})).await;
        assert_eq!(s, StatusCode::OK, "{axis}");
        let got: Option<i64> = e.sql().query_row(&format!("SELECT {col} FROM user_item_state WHERE item_id=1"), [], |r| r.get(0)).unwrap();
        assert_eq!(got, Some(val), "{axis}");
    }
    let status: String = e.sql().query_row("SELECT status FROM user_item_state WHERE item_id=1", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "unread", "override creates the row as unread");
    e.post("/api/items/1/override", json!({"axis": "teachability", "value": null})).await;
    let got: Option<i64> = e.sql().query_row("SELECT override_teachability FROM user_item_state WHERE item_id=1", [], |r| r.get(0)).unwrap();
    assert_eq!(got, None);
    // overriding does not clobber an existing status
    e.post("/api/items/2/state", json!({"status": "reading"})).await;
    e.post("/api/items/2/override", json!({"axis": "diff_conceptual", "value": 3})).await;
    let status: String = e.sql().query_row("SELECT status FROM user_item_state WHERE item_id=2", [], |r| r.get(0)).unwrap();
    assert_eq!(status, "reading");
}

#[tokio::test]
async fn s3_state_writes_row() {
    let e = Env::new();
    e.post("/api/items/3/state", json!({"status": "too_hard", "note": "later"})).await;
    let (st, note): (String, Option<String>) =
        e.sql().query_row("SELECT status, note FROM user_item_state WHERE item_id=3", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((st.as_str(), note.as_deref()), ("too_hard", Some("later")));
    // a later status without a note keeps the note
    e.post("/api/items/3/state", json!({"status": "reading"})).await;
    let note: Option<String> = e.sql().query_row("SELECT note FROM user_item_state WHERE item_id=3", [], |r| r.get(0)).unwrap();
    assert_eq!(note.as_deref(), Some("later"));
}
