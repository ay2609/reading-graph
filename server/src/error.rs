use axum::{http::StatusCode, response::{IntoResponse, Response}, Json};
use serde_json::json;

/// Everything that can go wrong. HTTP handlers turn it into `{"error": "..."}` with the right status (docs/api.md).
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("DB schema v{found} is older than v{required}; run the pipeline (pipeline.db.migrate) first")]
    SchemaTooOld { found: i64, required: i64 },
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    NotFound(String),
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn bad(msg: impl Into<String>) -> Error {
    Error::BadRequest(msg.into())
}

pub fn not_found(msg: impl Into<String>) -> Error {
    Error::NotFound(msg.into())
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let status = match self {
            Error::BadRequest(_) => StatusCode::BAD_REQUEST,
            Error::NotFound(_) => StatusCode::NOT_FOUND,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (status, Json(json!({ "error": self.to_string() }))).into_response()
    }
}
