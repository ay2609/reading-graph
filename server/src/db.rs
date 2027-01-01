//! Opening the database. The server never migrates or creates tables, and never touches the sqlite-vec tables.
use crate::error::{Error, Result};
use rusqlite::{Connection, OpenFlags};
use std::{path::Path, time::Duration};

include!(concat!(env!("OUT_DIR"), "/required_schema.rs"));

pub fn open_db(path: &Path) -> Result<Connection> {
    // no SQLITE_OPEN_CREATE: a wrong path must fail, not make an empty DB
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", true)?;
    let found: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if found < REQUIRED_SCHEMA {
        return Err(Error::SchemaTooOld { found, required: REQUIRED_SCHEMA });
    }
    if found > REQUIRED_SCHEMA {
        eprintln!("kg-server: warning: DB schema v{found} is newer than v{REQUIRED_SCHEMA} this server was built for");
    }
    Ok(conn)
}

/// Follows `canonical_id` until NULL. Unknown ids come back unchanged.
pub fn canonical(conn: &Connection, mut id: i64) -> Result<i64> {
    for _ in 0..100 {
        let next: Option<i64> = conn
            .query_row("SELECT canonical_id FROM concepts WHERE id=?", [id], |r| r.get(0))
            .unwrap_or(None);
        match next {
            Some(n) if n != id => id = n,
            _ => break,
        }
    }
    Ok(id)
}

pub fn concept_exists(conn: &Connection, id: i64) -> Result<bool> {
    Ok(conn.query_row("SELECT count(*) FROM concepts WHERE id=?", [id], |r| r.get::<_, i64>(0))? > 0)
}

pub fn item_exists(conn: &Connection, id: i64) -> Result<bool> {
    Ok(conn.query_row("SELECT count(*) FROM items WHERE id=?", [id], |r| r.get::<_, i64>(0))? > 0)
}
