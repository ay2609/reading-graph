//! Shared helpers: every test works on its own copy of the fixture DB (created from synthetic SQL).
#![allow(dead_code)]
use axum::{body::Body, http::{Request, StatusCode}, Router};
use http_body_util::BodyExt;
use kg_server::{app, open_db, AppState};
use rusqlite::Connection;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tower::ServiceExt;

pub const PAPERS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/papers");
pub const TEXT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/text");
pub const FOUNDATIONS: &str = "demo-foundations";

pub struct Env {
    pub dir: tempfile::TempDir,
    pub db_path: PathBuf,
    pub app: Router,
}

impl Env {
    pub fn new() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("kg.db");
        init_fixture(&db_path);
        let conn = open_db(&db_path).expect("fixture opens");
        // web dir deliberately missing: the server must still start
        let state = AppState::new(conn, PAPERS.into(), TEXT.into(), dir.path().join("no-web-dist"));
        let app = app(state);
        Env { dir, db_path, app }
    }

    /// A second, direct connection for checking what the API wrote.
    pub fn sql(&self) -> Connection {
        Connection::open(&self.db_path).unwrap()
    }

    pub async fn get(&self, path: &str) -> (StatusCode, Value) {
        let (s, _, b) = self.raw(Request::get(path).body(Body::empty()).unwrap()).await;
        (s, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }

    pub async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        let req = Request::post(path).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let (s, _, b) = self.raw(req).await;
        (s, serde_json::from_slice(&b).unwrap_or(Value::Null))
    }

    pub async fn raw(&self, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let (parts, body) = resp.into_parts();
        (parts.status, parts.headers, body.collect().await.unwrap().to_bytes().to_vec())
    }

    pub fn item_id(&self, slug: &str) -> i64 {
        self.sql().query_row("SELECT id FROM items WHERE slug=?", [slug], |r| r.get(0)).unwrap()
    }
}

pub fn copy_fixture_with_version(dir: &Path, version: i64) -> PathBuf {
    let p = dir.join("old.db");
    init_fixture(&p);
    Connection::open(&p).unwrap().pragma_update(None, "user_version", version).unwrap();
    p
}

pub fn ids(v: &Value, key: &str) -> Vec<i64> {
    v[key].as_array().unwrap().iter().map(|x| x["id"].as_i64().unwrap()).collect()
}

fn init_fixture(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(include_str!("../../../schema.sql")).unwrap();
    db.execute_batch(include_str!("../../../migrations/002_gold_and_reviews.sql")).unwrap();
    db.execute_batch(include_str!("../../../tests/demo.sql")).unwrap();
}
