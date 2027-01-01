//! kg-server: the knowledge-graph HTTP API (contract: docs/api.md). The binary in main.rs is a thin wrapper.
pub mod db;
pub mod error;
pub mod graph;
pub mod knowledge;
pub mod routes;

pub use db::{open_db, REQUIRED_SCHEMA};
pub use error::Error;
pub use routes::{app, AppState};
