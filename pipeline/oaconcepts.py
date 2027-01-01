"""Local index of OpenAlex's 65k legacy concepts (each has a Wikidata QID) for concept linking.

    .venv/bin/python -m pipeline.oaconcepts build      # one-off, ~minutes on MPS; writes var/oa_concepts.db

Source: the public OpenAlex snapshot, downloaded to var/openalex-concepts/ (parquet, ~10 MB).
Keyless API search has a small daily budget, so linking searches this local copy instead.
"""
import glob
import sqlite3
import sys
import time
from pathlib import Path

import numpy as np
import sqlite_vec

from .db import VAR

SRC = Path(__file__).resolve().parents[1] / "var" / "openalex-concepts"
DB = VAR / "oa_concepts.db"


def connect() -> sqlite3.Connection:
    db = sqlite3.connect(DB)
    db.row_factory = sqlite3.Row
    db.enable_load_extension(True)
    sqlite_vec.load(db)
    db.enable_load_extension(False)
    return db


def build() -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq
    from . import embed
    t = pa.concat_tables([pq.read_table(f, columns=["id", "display_name", "level", "description", "wikidata", "ids", "works_count"])
                          for f in sorted(glob.glob(str(SRC / "*.parquet")))], promote_options="default")
    rows = [r for r in t.to_pylist() if r.get("wikidata")]
    DB.unlink(missing_ok=True)
    db = connect()
    db.execute("CREATE TABLE concepts (rowid INTEGER PRIMARY KEY, oa_id TEXT, name TEXT, lname TEXT, level INTEGER, description TEXT, qid TEXT, wikipedia TEXT, works INTEGER)")
    db.execute("CREATE VIRTUAL TABLE vec USING vec0(rowid INTEGER PRIMARY KEY, embedding float[1024] distance_metric=cosine)")
    db.execute("CREATE INDEX idx_lname ON concepts(lname)")
    for i, r in enumerate(rows):
        ids = r.get("ids") or {}
        db.execute("INSERT INTO concepts VALUES (?,?,?,?,?,?,?,?,?)", (
            i, r["id"].rsplit("/", 1)[-1], r["display_name"], r["display_name"].lower(), int(r["level"] or 0), r.get("description") or "",
            r["wikidata"].rsplit("/", 1)[-1], ids.get("wikipedia"), int(r.get("works_count") or 0)))
    t0 = time.time()
    texts = [f"{r['display_name']}: {r.get('description') or ''}" for r in rows]
    for k in range(0, len(texts), 2048):
        v = embed.qwen(texts[k:k + 2048])
        db.executemany("INSERT INTO vec (rowid, embedding) VALUES (?,?)", [(k + j, x.tobytes()) for j, x in enumerate(v)])
        db.commit()
        print(f"{k + len(v)}/{len(texts)} {time.time() - t0:.0f}s", flush=True)
    db.commit()


def candidates(db, name: str, vec: np.ndarray, k: int = 6) -> list[sqlite3.Row]:
    """Exact-name matches first, then nearest neighbours by embedding."""
    exact = db.execute("SELECT * FROM concepts WHERE lname=? ORDER BY works DESC LIMIT 2", (name.lower(),)).fetchall()
    near = db.execute("SELECT c.*, v.distance FROM vec v JOIN concepts c ON c.rowid=v.rowid WHERE v.embedding MATCH ? AND k=? ORDER BY v.distance",
                      (vec.astype(np.float32).tobytes(), k)).fetchall()
    seen, out = set(), []
    for r in [*exact, *near]:
        if r["rowid"] not in seen:
            seen.add(r["rowid"])
            out.append(r)
    return out[:k]


if __name__ == "__main__" and sys.argv[1:] == ["build"]:
    build()
