"""SQLite + sqlite-vec access. The DB lives at var/kg.db; schema.sql is the source of truth."""
import os
import sqlite3
from pathlib import Path

import sqlite_vec

ROOT = Path(__file__).resolve().parent.parent
VAR = ROOT / "var"
DB_PATH = Path(os.environ["KG_DB"]).resolve() if os.environ.get("KG_DB") else VAR / "kg.db"  # KG_DB: run against a copy
PAPERS = Path(os.environ.get("KG_PAPERS", VAR / "papers"))

# Vector tables: name -> dimension. Item vectors keyed by items.id, concept vectors by concepts.id.
VEC_TABLES = {
    "item_vec_qwen": 1024,     # Qwen3-Embedding-0.6B over title + abstract + summary
    "item_vec_specter": 768,   # SPECTER2 over title [SEP] abstract
    "concept_vec_qwen": 1024,  # Qwen3-Embedding-0.6B over "name: definition"
}


MIGRATIONS = ROOT / "migrations"


def schema_version() -> int:
    """Latest schema version this code knows: 1 (schema.sql) plus the numbered migrations."""
    return max([1] + [int(f.name[:3]) for f in MIGRATIONS.glob("[0-9][0-9][0-9]_*.sql")])


def migrate(db: sqlite3.Connection) -> None:
    """schema.sql = frozen v1 baseline; migrations/NNN_*.sql applied in order; PRAGMA user_version tracks it."""
    v = db.execute("PRAGMA user_version").fetchone()[0]
    if v == 0:  # fresh DB, or one built before versioning (identical to the v1 baseline)
        db.executescript((ROOT / "schema.sql").read_text())
        db.execute("PRAGMA user_version = 1")
        v = 1
    for f in sorted(MIGRATIONS.glob("[0-9][0-9][0-9]_*.sql")):
        n = int(f.name[:3])
        if n > v:
            db.executescript(f.read_text())
            db.execute(f"PRAGMA user_version = {n}")
            v = n
    db.commit()


def connect(path: Path = DB_PATH) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=60)
    db.row_factory = sqlite3.Row
    db.enable_load_extension(True)
    sqlite_vec.load(db)
    db.enable_load_extension(False)
    migrate(db)
    for name, dim in VEC_TABLES.items():
        db.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS {name} USING vec0(id INTEGER PRIMARY KEY, embedding float[{dim}] distance_metric=cosine)")
    return db
