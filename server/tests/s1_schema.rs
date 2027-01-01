//! S1: the server refuses to start on a DB older than the migrations it was built for.
mod common;
use common::*;
use kg_server::{open_db, REQUIRED_SCHEMA};


#[test]
fn s1_required_schema_is_highest_migration() {
    assert_eq!(REQUIRED_SCHEMA, 2);
}

#[test]
fn s1_open_db_accepts_fixture() {
    assert!(open_db(&Env::new().db_path).is_ok());
}

#[test]
fn s1_open_db_rejects_version_1() {
    let dir = tempfile::tempdir().unwrap();
    let p = copy_fixture_with_version(dir.path(), 1);
    let err = open_db(&p).err().expect("must error");
    assert_eq!(err.to_string(), "DB schema v1 is older than v2; run the pipeline (pipeline.db.migrate) first");
}

#[test]
fn s1_open_db_missing_file_errors_and_does_not_create() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("nope.db");
    assert!(open_db(&p).is_err());
    assert!(!p.exists());
}


