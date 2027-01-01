//! Router and handlers. One handler per endpoint of docs/api.md.
use crate::db::{canonical, concept_exists, item_exists};
use crate::error::{bad, not_found, Result};
use crate::graph::{self, FLAG_BELOW};
use crate::knowledge;
use axum::{
    body::Bytes,
    extract::{Path, Query, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{any, get, post},
    Json, Router,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap},
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
};
use tower::ServiceExt;
use tower_http::{compression::CompressionLayer, services::{ServeDir, ServeFile}};

pub struct AppState {
    db: Mutex<Connection>,
    papers: PathBuf,
    text: PathBuf,
    web: PathBuf,
}

impl AppState {
    pub fn new(conn: Connection, papers: PathBuf, text: PathBuf, web: PathBuf) -> AppState {
        AppState { db: Mutex::new(conn), papers, text, web }
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

type S = State<Arc<AppState>>;

pub fn app(state: AppState) -> Router {
    Router::new()
        .route("/api/meta", get(meta))
        .route("/api/graph/items", get(graph_items))
        .route("/api/graph/concepts", get(graph_concepts))
        .route("/api/items/{id}", get(item_detail))
        .route("/api/items/{id}/pdf", get(item_pdf))
        .route("/api/items/{id}/text", get(item_text))
        .route("/api/items/{id}/state", post(post_state))
        .route("/api/items/{id}/override", post(post_override))
        .route("/api/concepts/{id}", get(concept_detail))
        .route("/api/next", get(next))
        .route("/api/review-queue", get(review_queue))
        .route("/api/judgements/prereq", post(post_prereq))
        .route("/api/judgements/merge", post(post_merge))
        .route("/api/judgements/pair", post(post_pair))
        .route("/api/{*rest}", any(|| async { not_found("no such endpoint") }))
        .fallback(static_files)
        .layer(middleware::from_fn(cache_headers))
        .layer(CompressionLayer::new())
        .with_state(Arc::new(state))
}

// ---------- small helpers

fn parse_id(s: &str) -> Result<i64> {
    s.parse().map_err(|_| bad(format!("'{s}' is not an id")))
}

fn json_body<T: DeserializeOwned>(body: &Bytes) -> Result<T> {
    serde_json::from_slice(body).map_err(|e| bad(format!("bad request body: {e}")))
}

fn parse_json_list(s: Option<String>) -> Value {
    s.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!([]))
}

/// Subquery: an item's primary topic subfield (falls back to its best-scoring topic).
const SUBFIELD: &str = "(SELECT subfield FROM item_topics t WHERE t.item_id=i.id ORDER BY is_primary DESC, score DESC LIMIT 1)";

/// Minimum number of items whose PRIMARY subfield it is for a subfield to count as a cluster.
const MIN_CLUSTER_ITEMS: usize = 3;

/// item id -> (primary subfield, cluster). Cluster = the primary subfield when >= MIN_CLUSTER_ITEMS items have it as primary;
/// else the item's highest-scored other topic subfield that qualifies; else none (a one-off subfield such as Molecular Biology never becomes a headline cluster).
fn item_clusters(conn: &Connection) -> Result<HashMap<i64, (Option<String>, Option<String>)>> {
    let sql = format!("SELECT i.id, {SUBFIELD} FROM items i ORDER BY i.id");
    let primary: Vec<(i64, Option<String>)> = conn.prepare(&sql)?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
    let mut count: HashMap<String, usize> = HashMap::new();
    for (_, sf) in &primary {
        if let Some(sf) = sf {
            *count.entry(sf.clone()).or_default() += 1;
        }
    }
    let ok = |sf: &str| count.get(sf).copied().unwrap_or(0) >= MIN_CLUSTER_ITEMS;
    let mut out = HashMap::new();
    let mut st = conn.prepare("SELECT subfield FROM item_topics WHERE item_id=? AND subfield IS NOT NULL ORDER BY is_primary DESC, score DESC")?;
    for (id, sf) in primary {
        let cluster = match &sf {
            Some(p) if ok(p) => Some(p.clone()),
            _ => {
                let others: Vec<String> = st.query_map([id], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?;
                others.into_iter().find(|o| ok(o))
            }
        };
        out.insert(id, (sf, cluster));
    }
    Ok(out)
}

fn item_titles(conn: &Connection) -> Result<HashMap<i64, String>> {
    Ok(conn.prepare("SELECT id, title FROM items")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?)
}

fn concept_names(conn: &Connection) -> Result<HashMap<i64, String>> {
    Ok(conn.prepare("SELECT id, name FROM concepts")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?)
}

fn knowledge_levels(conn: &Connection) -> Result<HashMap<i64, String>> {
    Ok(conn.prepare("SELECT concept_id, level FROM user_concept_knowledge")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?)
}

// ---------- static files and headers

async fn cache_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_owned();
    let mut resp = next.run(req).await;
    if !path.starts_with("/api/") && resp.status().is_success() {
        let value = if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
        resp.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    }
    resp
}

async fn static_files(State(s): S, req: Request) -> Response {
    let index = s.web.join("index.html");
    if !index.is_file() {
        let page = "<!doctype html><title>kg-server</title><h1>kg-server is running</h1>\
                    <p>The web UI is not built yet: build the web UI (<code>make web</code>) or pass <code>--web</code>.</p>\
                    <p>The API is at <a href=\"/api/meta\">/api/meta</a>.</p>";
        return (StatusCode::NOT_FOUND, Html(page)).into_response();
    }
    let service = ServeDir::new(&s.web).fallback(ServeFile::new(index)); // SPA: unknown paths get index.html
    match service.oneshot(req).await {
        Ok(resp) => resp.into_response(),
        Err(never) => match never {},
    }
}

// ---------- GET endpoints

async fn meta(State(s): S) -> Result<Json<Value>> {
    let c = s.conn();
    let one = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0));
    let strings = |sql: &str| -> Result<Vec<String>> {
        Ok(c.prepare(sql)?.query_map([], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?)
    };
    Ok(Json(json!({
        "schema_required": crate::db::REQUIRED_SCHEMA,
        "db_user_version": one("PRAGMA user_version")?,
        "items": one("SELECT count(*) FROM items")?,
        "concepts": one("SELECT count(*) FROM concepts WHERE canonical_id IS NULL AND id IN (SELECT concept_id FROM item_concepts)")?,
        "concept_edges": one("SELECT count(*) FROM concept_prereq_final")?,
        "subfields": strings("SELECT DISTINCT subfield FROM item_topics WHERE is_primary=1 AND subfield IS NOT NULL ORDER BY 1")?,
        "genres": strings("SELECT DISTINCT genre FROM items WHERE genre IS NOT NULL ORDER BY 1")?,
    })))
}

async fn graph_items(State(s): S) -> Result<Json<Value>> {
    let c = s.conn();
    let sql = format!(
        "SELECT i.id, i.slug, i.title, i.year, i.genre, {SUBFIELD}, i.rank_conceptual, i.rank_teachability, i.rank_linguistic,
                coalesce(u.status,'unread')
         FROM items i LEFT JOIN user_item_state u ON u.item_id=i.id ORDER BY i.id"
    );
    let nodes: Vec<Value> = c
        .prepare(&sql)?
        .query_map([], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "slug": r.get::<_, String>(1)?, "title": r.get::<_, String>(2)?,
                      "year": r.get::<_, Option<i64>>(3)?, "genre": r.get::<_, Option<String>>(4)?, "subfield": r.get::<_, Option<String>>(5)?,
                      "rank_conceptual": r.get::<_, Option<f64>>(6)?, "rank_teachability": r.get::<_, Option<f64>>(7)?,
                      "rank_linguistic": r.get::<_, Option<f64>>(8)?, "status": r.get::<_, String>(9)?}))
        })?
        .collect::<std::result::Result<_, _>>()?;
    let clusters = item_clusters(&c)?;
    let mut nodes = nodes;
    for n in nodes.iter_mut() {
        let id = n["id"].as_i64().unwrap();
        n["cluster"] = json!(clusters.get(&id).and_then(|x| x.1.clone()));
    }
    let mut edges: Vec<Value> = graph::item_graph(&c)?
        .into_iter()
        .map(|((s, d), w)| json!({"src": s, "dst": d, "kind": "prereq", "weight": w, "flagged": w < FLAG_BELOW}))
        .collect();
    let mut st = c.prepare("SELECT src_id, dst_id, weight FROM item_edges WHERE type='similar' ORDER BY src_id, dst_id")?;
    for row in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<f64>>(2)?)))? {
        let (src, dst, w) = row?;
        edges.push(json!({"src": src, "dst": dst, "kind": "similar", "weight": w, "flagged": false}));
    }
    Ok(Json(json!({"nodes": nodes, "edges": edges})))
}

async fn graph_concepts(State(s): S) -> Result<Json<Value>> {
    let c = s.conn();
    let nodes: Vec<Value> = c
        .prepare(
            "SELECT c.id, c.name, c.wikidata_id, c.aliases,
                    (SELECT count(DISTINCT item_id) FROM item_concepts WHERE concept_id=c.id),
                    coalesce((SELECT avg(i.rank_conceptual) FROM item_concepts ic JOIN items i ON i.id=ic.item_id WHERE ic.concept_id=c.id AND ic.role='introduces'),
                             (SELECT avg(i.rank_conceptual) FROM item_concepts ic JOIN items i ON i.id=ic.item_id WHERE ic.concept_id=c.id)),
                    k.level
             FROM concepts c LEFT JOIN user_concept_knowledge k ON k.concept_id=c.id
             WHERE c.canonical_id IS NULL AND c.id IN (SELECT concept_id FROM item_concepts) ORDER BY c.id",
        )?
        .query_map([], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "wikidata_id": r.get::<_, Option<String>>(2)?,
                      "aliases": parse_json_list(r.get::<_, Option<String>>(3)?),
                      "n_items": r.get::<_, i64>(4)?, "difficulty": r.get::<_, Option<f64>>(5)?, "level": r.get::<_, Option<String>>(6)?}))
        })?
        .collect::<std::result::Result<_, _>>()?;
    // cluster per concept: most common primary subfield among the items mentioning it (ties: alphabetical)
    let clusters = item_clusters(&c)?;
    let mut by_concept: HashMap<i64, HashMap<String, BTreeSet<i64>>> = HashMap::new();
    let mut by_concept_cl: HashMap<i64, HashMap<String, BTreeSet<i64>>> = HashMap::new();
    {
        let mut st = c.prepare("SELECT concept_id, item_id FROM item_concepts")?;
        for row in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))? {
            let (cid, iid) = row?;
            if let Some((sf, cl)) = clusters.get(&iid) {
                if let Some(sf) = sf {
                    by_concept.entry(cid).or_default().entry(sf.clone()).or_default().insert(iid);
                }
                if let Some(cl) = cl {
                    by_concept_cl.entry(cid).or_default().entry(cl.clone()).or_default().insert(iid);
                }
            }
        }
    }
    let mut nodes = nodes;
    for n in nodes.iter_mut() {
        let cid = n["id"].as_i64().unwrap();
        let best = by_concept
            .get(&cid)
            .and_then(|m| m.iter().max_by(|a, b| a.1.len().cmp(&b.1.len()).then(b.0.cmp(a.0))).map(|(k, _)| k.clone()));
        n["subfield"] = json!(best);
        let cl = by_concept_cl
            .get(&cid)
            .and_then(|m| m.iter().max_by(|a, b| a.1.len().cmp(&b.1.len()).then(b.0.cmp(a.0))).map(|(k, _)| k.clone()));
        n["cluster"] = json!(cl);
    }
    let edges: Vec<Value> = c
        .prepare("SELECT src_id, dst_id, confidence, sources, flagged FROM concept_prereq_final ORDER BY src_id, dst_id")?
        .query_map([], |r| {
            Ok(json!({"src": r.get::<_, i64>(0)?, "dst": r.get::<_, i64>(1)?, "confidence": r.get::<_, f64>(2)?,
                      "sources": r.get::<_, String>(3)?, "flagged": r.get::<_, i64>(4)? != 0}))
        })?
        .collect::<std::result::Result<_, _>>()?;
    Ok(Json(json!({"nodes": nodes, "edges": edges})))
}

/// (api name, score column, rank column) for the four scored axes.
const AXES: [(&str, Option<&str>); 4] = [
    ("diff_conceptual", Some("rank_conceptual")),
    ("teachability", Some("rank_teachability")),
    ("diff_linguistic", Some("rank_linguistic")),
    ("research_orientation", None),
];

fn scores(c: &Connection, item_id: i64) -> Result<Value> {
    let mut out = serde_json::Map::new();
    for (axis, rank_col) in AXES {
        let rank = rank_col.map_or("NULL".to_string(), |r| format!("i.{r}"));
        let sql = format!(
            "SELECT i.{axis}, i.{axis}_why, {rank}, u.override_{axis} FROM items i LEFT JOIN user_item_state u ON u.item_id=i.id WHERE i.id=?"
        );
        let v = c.query_row(&sql, [item_id], |r| {
            Ok(json!({"value": r.get::<_, Option<i64>>(0)?, "why": r.get::<_, Option<String>>(1)?,
                      "rank": r.get::<_, Option<f64>>(2)?, "override": r.get::<_, Option<i64>>(3)?}))
        })?;
        out.insert(axis.to_string(), v);
    }
    Ok(Value::Object(out))
}

fn item_concepts_by_role(c: &Connection, item_id: i64, levels: &HashMap<i64, String>) -> Result<Value> {
    let mut out = serde_json::Map::new();
    for role in ["introduces", "uses", "assumes"] {
        let list: Vec<Value> = c
            .prepare(
                "SELECT ic.concept_id, c.name, ic.salience, ic.evidence FROM item_concepts ic JOIN concepts c ON c.id=ic.concept_id
                 WHERE ic.item_id=? AND ic.role=? ORDER BY ic.salience DESC, ic.concept_id",
            )?
            .query_map(params![item_id, role], |r| {
                let id: i64 = r.get(0)?;
                Ok(json!({"id": id, "name": r.get::<_, String>(1)?, "salience": r.get::<_, Option<f64>>(2)?,
                          "evidence": r.get::<_, Option<String>>(3)?, "level": levels.get(&id)}))
            })?
            .collect::<std::result::Result<_, _>>()?;
        out.insert(role.to_string(), Value::Array(list));
    }
    Ok(Value::Object(out))
}

async fn item_detail(State(s): S, Path(id): Path<String>) -> Result<Json<Value>> {
    let id = parse_id(&id)?;
    let c = s.conn();
    let row = c
        .query_row(
            "SELECT slug, title, authors, year, venue, url, doi, arxiv, genre, llm_summary, abstract, pages, pdf_path, text_path FROM items WHERE id=?",
            [id],
            |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<i64>>(3)?,
                    r.get::<_, Option<String>>(4)?, r.get::<_, Option<String>>(5)?, r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?, r.get::<_, Option<String>>(8)?, r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?, r.get::<_, Option<i64>>(11)?, r.get::<_, Option<String>>(12)?, r.get::<_, Option<String>>(13)?))
            },
        )
        .optional()?
        .ok_or_else(|| not_found(format!("no item {id}")))?;
    let (slug, title, authors, year, venue, url, doi, arxiv, genre, summary, abstract_, pages, pdf_path, text_path) = row;
    let has_pdf = pdf_file(&s.papers, pdf_path.as_deref()).is_some();
    let has_text = pdf_file(&s.text, text_path.as_deref()).is_some();

    let topics: Vec<Value> = c
        .prepare("SELECT topic, subfield, field, score, is_primary FROM item_topics WHERE item_id=? ORDER BY score DESC, topic_id")?
        .query_map([id], |r| {
            Ok(json!({"topic": r.get::<_, String>(0)?, "subfield": r.get::<_, Option<String>>(1)?, "field": r.get::<_, Option<String>>(2)?,
                      "score": r.get::<_, Option<f64>>(3)?, "primary": r.get::<_, i64>(4)? != 0}))
        })?
        .collect::<std::result::Result<_, _>>()?;

    let titles = item_titles(&c)?;
    let graph = graph::item_graph(&c)?;
    let link = |other: i64, w: f64| json!({"id": other, "title": titles.get(&other), "weight": w, "flagged": w < FLAG_BELOW});
    let before: Vec<Value> = graph.iter().filter(|((_, d), _)| *d == id).map(|((s, _), w)| link(*s, *w)).collect();
    let after: Vec<Value> = graph.iter().filter(|((s, _), _)| *s == id).map(|((_, d), w)| link(*d, *w)).collect();
    let similar: Vec<Value> = c
        .prepare("SELECT CASE WHEN src_id=?1 THEN dst_id ELSE src_id END, weight FROM item_edges WHERE type='similar' AND (src_id=?1 OR dst_id=?1) ORDER BY weight DESC")?
        .query_map([id], |r| {
            let other: i64 = r.get(0)?;
            Ok(json!({"id": other, "title": titles.get(&other), "weight": r.get::<_, Option<f64>>(1)?}))
        })?
        .collect::<std::result::Result<_, _>>()?;
    let state = c
        .query_row("SELECT status, note, updated_at FROM user_item_state WHERE item_id=?", [id], |r| {
            Ok(json!({"status": r.get::<_, String>(0)?, "note": r.get::<_, Option<String>>(1)?, "updated_at": r.get::<_, Option<String>>(2)?}))
        })
        .optional()?
        .unwrap_or_else(|| json!({"status": "unread", "note": null, "updated_at": null}));

    Ok(Json(json!({
        "id": id, "slug": slug, "title": title, "authors": parse_json_list(authors), "year": year, "venue": venue, "url": url,
        "doi": doi, "arxiv": arxiv, "genre": genre, "summary": summary, "abstract": abstract_, "pages": pages, "has_pdf": has_pdf, "has_text": has_text,
        "scores": scores(&c, id)?, "topics": topics,
        "concepts": item_concepts_by_role(&c, id, &knowledge_levels(&c)?)?,
        "before": before, "after": after, "similar": similar, "state": state,
    })))
}

/// The PDF's path when it exists and stays inside the papers folder.
fn pdf_file(papers: &std::path::Path, pdf_path: Option<&str>) -> Option<PathBuf> {
    let full = papers.join(pdf_path?).canonicalize().ok()?;
    let root = papers.canonicalize().ok()?;
    (full.starts_with(&root) && full.is_file()).then_some(full)
}

async fn item_pdf(State(s): S, Path(id): Path<String>, req: Request) -> Result<Response> {
    let id = parse_id(&id)?;
    let pdf_path: Option<String> = {
        let c = s.conn();
        c.query_row("SELECT pdf_path FROM items WHERE id=?", [id], |r| r.get(0)).optional()?.ok_or_else(|| not_found(format!("no item {id}")))?
    };
    let file = pdf_file(&s.papers, pdf_path.as_deref()).ok_or_else(|| not_found("no PDF for this item"))?;
    match ServeFile::new(file).oneshot(req).await {
        Ok(resp) => Ok(resp.into_response()),
        Err(never) => match never {},
    }
}

async fn item_text(State(s): S, Path(id): Path<String>) -> Result<Response> {
    let id = parse_id(&id)?;
    let text_path: Option<String> = {
        let c = s.conn();
        c.query_row("SELECT text_path FROM items WHERE id=?", [id], |r| r.get(0)).optional()?.ok_or_else(|| not_found(format!("no item {id}")))?
    };
    let file = pdf_file(&s.text, text_path.as_deref()).ok_or_else(|| not_found("no text for this item"))?;
    let body = std::fs::read(&file).map_err(|_| not_found("no text for this item"))?;
    Ok(([(header::CONTENT_TYPE, "text/markdown; charset=utf-8")], body).into_response())
}

async fn concept_detail(State(s): S, Path(id): Path<String>) -> Result<Json<Value>> {
    let id = parse_id(&id)?;
    let c = s.conn();
    if !concept_exists(&c, id)? {
        return Err(not_found(format!("no concept {id}")));
    }
    let id = canonical(&c, id)?; // a merged id answers with the canonical concept
    let (name, aliases, definition, wikidata_id, wikipedia_url) = c.query_row(
        "SELECT name, aliases, definition, wikidata_id, wikipedia_url FROM concepts WHERE id=?",
        [id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?)),
    )?;
    let level = knowledge_levels(&c)?.get(&id).cloned();
    let mut items = serde_json::Map::new();
    for role in ["introduces", "uses", "assumes"] {
        let list: Vec<Value> = c
            .prepare("SELECT i.id, i.title FROM item_concepts ic JOIN items i ON i.id=ic.item_id WHERE ic.concept_id=? AND ic.role=? ORDER BY i.id")?
            .query_map(params![id, role], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "title": r.get::<_, String>(1)?})))?
            .collect::<std::result::Result<_, _>>()?;
        items.insert(role.to_string(), Value::Array(list));
    }
    let edge_list = |sql: &str| -> Result<Vec<Value>> {
        Ok(c.prepare(sql)?
            .query_map([id], |r| {
                Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "confidence": r.get::<_, f64>(2)?, "flagged": r.get::<_, i64>(3)? != 0}))
            })?
            .collect::<std::result::Result<_, _>>()?)
    };
    let prereqs = edge_list(
        "SELECT c.id, c.name, f.confidence, f.flagged FROM concept_prereq_final f JOIN concepts c ON c.id=f.src_id WHERE f.dst_id=? ORDER BY f.confidence DESC, c.id",
    )?;
    let dependants = edge_list(
        "SELECT c.id, c.name, f.confidence, f.flagged FROM concept_prereq_final f JOIN concepts c ON c.id=f.dst_id WHERE f.src_id=? ORDER BY f.confidence DESC, c.id",
    )?;
    Ok(Json(json!({
        "id": id, "name": name, "aliases": parse_json_list(aliases), "definition": definition, "wikidata_id": wikidata_id,
        "wikipedia_url": wikipedia_url, "level": level, "items": items, "prereqs": prereqs, "dependants": dependants,
    })))
}

#[derive(Deserialize)]
struct NextQuery {
    limit: Option<usize>,
    subfield: Option<String>,
}

async fn next(State(s): S, Query(q): Query<NextQuery>) -> Result<Json<Value>> {
    let c = s.conn();
    Ok(Json(knowledge::next_read(&c, q.limit.unwrap_or(8), q.subfield.as_deref())?))
}

async fn review_queue(State(s): S) -> Result<Json<Value>> {
    let c = s.conn();
    let names = concept_names(&c)?;
    let rows: Vec<(String, i64, i64, String, bool, bool, Option<String>)> = c
        .prepare(
            "SELECT kind, a_id, b_id, stratum, pipeline, verdict, note FROM independent_reviews
             WHERE kind IN ('prereq','merge') AND verdict IS NOT NULL AND verdict != pipeline ORDER BY kind, a_id, b_id, model",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get::<_, i64>(4)? != 0, r.get::<_, i64>(5)? != 0, r.get(6)?)))?
        .collect::<std::result::Result<_, _>>()?;
    let mut seen = BTreeSet::new();
    let mut out: Vec<(bool, Value)> = Vec::new();
    for (kind, a, b, stratum, pipeline, reviewer, note) in rows {
        if !seen.insert((kind.clone(), a, b)) {
            continue; // same pair judged by two reviewer models: one entry
        }
        let (ca, cb) = (canonical(&c, a)?, canonical(&c, b)?);
        let (current, owner): (&str, Option<bool>) = if kind == "prereq" {
            let state = match c.query_row("SELECT flagged FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [ca, cb], |r| r.get::<_, i64>(0)).optional()? {
                None => "absent",
                Some(0) => "solid",
                Some(_) => "flagged",
            };
            let human: Option<f64> = c
                .query_row("SELECT confidence FROM concept_prereqs WHERE src_id=? AND dst_id=? AND source='human'", [ca, cb], |r| r.get(0))
                .optional()?;
            (state, human.map(|conf| conf > 0.0))
        } else {
            let same: Option<i64> = c.query_row("SELECT same FROM gold_merges WHERE a_id=? AND b_id=?", [a, b], |r| r.get(0)).optional()?;
            (if ca == cb { "merged" } else { "apart" }, same.map(|x| x != 0))
        };
        let name = |id: i64| json!({"id": id, "name": names.get(&id)});
        out.push((owner.is_some(), json!({"kind": kind, "a": name(a), "b": name(b), "stratum": stratum, "pipeline": pipeline,
                                          "reviewer": reviewer, "note": note, "current": current, "owner": owner})));
    }
    out.sort_by_key(|(decided, _)| *decided); // stable: undecided first, rows already ordered by kind, a, b
    Ok(Json(json!({"items": out.into_iter().map(|(_, v)| v).collect::<Vec<_>>()})))
}

// ---------- POST endpoints

#[derive(Deserialize)]
struct StateBody {
    status: String,
    note: Option<String>,
}

async fn post_state(State(s): S, Path(id): Path<String>, body: Bytes) -> Result<Json<Value>> {
    let id = parse_id(&id)?;
    let b: StateBody = json_body(&body)?;
    if !["unread", "reading", "read", "understood", "too_hard"].contains(&b.status.as_str()) {
        return Err(bad(format!("unknown status '{}'", b.status)));
    }
    let mut c = s.conn();
    if !item_exists(&c, id)? {
        return Err(not_found(format!("no item {id}")));
    }
    c.execute(
        "INSERT INTO user_item_state (item_id, status, note, updated_at) VALUES (?1, ?2, ?3, datetime('now'))
         ON CONFLICT(item_id) DO UPDATE SET status=excluded.status, note=coalesce(excluded.note, note), updated_at=excluded.updated_at",
        params![id, b.status, b.note],
    )?;
    let (known, partial) = knowledge::rebuild(&mut c)?;
    let (status, note, updated_at): (String, Option<String>, String) =
        c.query_row("SELECT status, note, updated_at FROM user_item_state WHERE item_id=?", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    Ok(Json(json!({"item_id": id, "status": status, "note": note, "updated_at": updated_at, "knowledge": {"known": known, "partial": partial}})))
}

#[derive(Deserialize)]
struct OverrideBody {
    axis: String,
    value: Option<i64>,
}

async fn post_override(State(s): S, Path(id): Path<String>, body: Bytes) -> Result<Json<Value>> {
    let id = parse_id(&id)?;
    let b: OverrideBody = json_body(&body)?;
    let axis = AXES.iter().map(|a| a.0).find(|a| *a == b.axis).ok_or_else(|| bad(format!("unknown axis '{}'", b.axis)))?;
    if b.value.is_some_and(|v| !(1..=5).contains(&v)) {
        return Err(bad("value must be 1..5 or null"));
    }
    let c = s.conn();
    if !item_exists(&c, id)? {
        return Err(not_found(format!("no item {id}")));
    }
    // `axis` comes from the fixed list above, so formatting it into the SQL is safe
    c.execute(
        &format!(
            "INSERT INTO user_item_state (item_id, status, override_{axis}, updated_at) VALUES (?1, 'unread', ?2, datetime('now'))
             ON CONFLICT(item_id) DO UPDATE SET override_{axis}=excluded.override_{axis}, updated_at=excluded.updated_at"
        ),
        params![id, b.value],
    )?;
    Ok(Json(scores(&c, id)?))
}

#[derive(Deserialize)]
struct PrereqBody {
    src_id: i64,
    dst_id: i64,
    correct: bool,
}

async fn post_prereq(State(s): S, body: Bytes) -> Result<Json<Value>> {
    let b: PrereqBody = json_body(&body)?;
    let mut c = s.conn();
    for id in [b.src_id, b.dst_id] {
        if !concept_exists(&c, id)? {
            return Err(not_found(format!("no concept {id}")));
        }
    }
    let (src, dst) = (canonical(&c, b.src_id)?, canonical(&c, b.dst_id)?);
    if src == dst {
        return Err(bad("src and dst are the same concept"));
    }
    let tx = c.transaction()?;
    tx.execute(
        "INSERT OR REPLACE INTO concept_prereqs (src_id, dst_id, confidence, source, verified) VALUES (?, ?, ?, 'human', 1)",
        params![src, dst, if b.correct { 0.99 } else { 0.0 }],
    )?;
    let mut applied = true;
    if b.correct {
        // mirror pipeline.prereqs.finalise: the owner's edge wins over the opposite direction, but never closes a cycle
        let reverse_is_human: bool = tx
            .query_row("SELECT sources FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [dst, src], |r| r.get::<_, String>(0))
            .optional()?
            .is_some_and(|s| s.split(',').any(|x| x == "human"));
        let others: Vec<(i64, i64)> = tx
            .prepare("SELECT src_id, dst_id FROM concept_prereq_final")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|&e| e != (src, dst) && (e != (dst, src) || reverse_is_human))
            .collect();
        if graph::has_path(&others, dst, src) {
            applied = false;
        } else {
            tx.execute("DELETE FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [dst, src])?;
            let existing: Option<(f64, String)> = tx
                .query_row("SELECT confidence, sources FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [src, dst], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let (conf, mut sources) = match existing {
                Some((conf, sources)) => (conf.max(0.99), sources.split(',').map(String::from).collect::<BTreeSet<_>>()),
                None => (0.99, BTreeSet::new()),
            };
            sources.insert("human".to_string());
            tx.execute(
                "INSERT OR REPLACE INTO concept_prereq_final (src_id, dst_id, confidence, sources, flagged) VALUES (?, ?, ?, ?, 0)",
                params![src, dst, conf, sources.into_iter().collect::<Vec<_>>().join(",")],
            )?;
        }
    } else {
        tx.execute("DELETE FROM concept_prereq_final WHERE src_id=? AND dst_id=?", [src, dst])?;
    }
    tx.commit()?;
    Ok(Json(json!({"src_id": b.src_id, "dst_id": b.dst_id, "correct": b.correct, "applied": applied})))
}

#[derive(Deserialize)]
struct MergeBody {
    a_id: i64,
    b_id: i64,
    same: bool,
}

async fn post_merge(State(s): S, body: Bytes) -> Result<Json<Value>> {
    let b: MergeBody = json_body(&body)?;
    if b.a_id == b.b_id {
        return Err(bad("a_id and b_id are the same concept"));
    }
    let c = s.conn();
    for id in [b.a_id, b.b_id] {
        if !concept_exists(&c, id)? {
            return Err(not_found(format!("no concept {id}")));
        }
    }
    c.execute(
        "INSERT INTO gold_merges (a_id, b_id, same, source) VALUES (?, ?, ?, 'owner')
         ON CONFLICT(a_id, b_id) DO UPDATE SET same=excluded.same, source='owner'",
        params![b.a_id, b.b_id, b.same],
    )?;
    Ok(Json(json!({"a_id": b.a_id, "b_id": b.b_id, "same": b.same})))
}

#[derive(Deserialize)]
struct PairBody {
    axis: String,
    a_id: i64,
    b_id: i64,
    winner_id: Option<i64>,
}

async fn post_pair(State(s): S, body: Bytes) -> Result<Json<Value>> {
    let b: PairBody = json_body(&body)?;
    if !["conceptual", "teachability", "linguistic"].contains(&b.axis.as_str()) {
        return Err(bad(format!("unknown axis '{}'", b.axis)));
    }
    if b.a_id == b.b_id {
        return Err(bad("a_id and b_id are the same item"));
    }
    if b.winner_id.is_some_and(|w| w != b.a_id && w != b.b_id) {
        return Err(bad("winner_id must be a_id, b_id or null"));
    }
    let c = s.conn();
    for id in [b.a_id, b.b_id] {
        if !item_exists(&c, id)? {
            return Err(not_found(format!("no item {id}")));
        }
    }
    c.execute(
        "INSERT INTO item_pair_judgements (axis, a_id, b_id, winner_id, source) VALUES (?, ?, ?, ?, 'owner')",
        params![b.axis, b.a_id, b.b_id, b.winner_id],
    )?;
    Ok(Json(json!({"id": c.last_insert_rowid()})))
}
