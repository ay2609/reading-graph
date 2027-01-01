//! In-process requests with the synthetic curriculum. No sockets.
mod common;
use axum::http::StatusCode;
use common::Env;

#[tokio::test]
async fn metadata_counts_match_demo() {
    let e = Env::new();
    let (status, meta) = e.get("/api/meta").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(meta["schema_required"], 2);
    assert_eq!(meta["db_user_version"], 2);
    assert_eq!(meta["items"], 4);
    assert_eq!(meta["concept_edges"], 2);
}

#[tokio::test]
async fn graph_and_review_queue() {
    let e = Env::new();
    let (status, graph) = e.get("/api/graph/items").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(graph["nodes"].as_array().unwrap().len(), 4);
    let (_, queue) = e.get("/api/review-queue").await;
    assert_eq!(queue["items"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn unknown_route_is_json_404() {
    let (status, body) = Env::new().get("/api/missing").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(body.is_object());
}
