"""End-to-end pipeline over the paper manifest.

    .venv/bin/python -m pipeline.run [--only slug,slug] [--model sonnet] [--skip-llm] [--skip-embed]

Steps (each cached / idempotent): manifest -> items/topics/refs, PDF -> markdown (Docling), formula features,
LLM extraction -> concepts + roles + llm prereqs, embeddings -> sqlite-vec, in-library citation edges, summary table.
The optional model step uses a configured CLI and can incur costs.
"""
import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

from rich.console import Console
from rich.table import Table

from . import extract, features
from .db import PAPERS, VAR, connect

console = Console()
TEXT_DIR = VAR / "text"


def upsert_item(db, m: dict) -> int:
    cols = dict(
        slug=m["slug"], doi=m.get("doi"), arxiv=m.get("arxiv"), openalex=m.get("openalex"), title=m["title"],
        authors=json.dumps(m.get("authors", [])), year=m.get("year"), venue=m.get("venue"), kind="paper",
        url=m.get("pdf_url"), pdf_path=m.get("pdf"), pdf_sha256=m.get("sha256"), pages=m.get("pages"),
        abstract=m.get("abstract"), cited_by_count=m.get("cited_by_count"),
    )
    keys = ", ".join(cols)
    db.execute(
        f"INSERT INTO items ({keys}) VALUES ({', '.join('?' * len(cols))}) "
        f"ON CONFLICT(slug) DO UPDATE SET {', '.join(f'{k}=excluded.{k}' for k in cols if k != 'slug')}",
        list(cols.values()),
    )
    item_id = db.execute("SELECT id FROM items WHERE slug=?", (m["slug"],)).fetchone()[0]
    db.execute("DELETE FROM item_topics WHERE item_id=?", (item_id,))
    primary = (m.get("primary_topic") or {}).get("id")
    for t in m.get("topics", []):
        db.execute(
            "INSERT INTO item_topics VALUES (?,?,?,?,?,?,?,?)",
            (item_id, t["id"], t["display_name"], t.get("subfield"), t.get("field"), t.get("domain"), t.get("score"), int(t["id"] == primary)),
        )
    db.executemany("INSERT OR IGNORE INTO item_refs VALUES (?,?)", [(item_id, r) for r in m.get("referenced_works", [])])
    return item_id


def to_markdown(slug: str, pdf: str) -> str:
    out = TEXT_DIR / f"{slug}.md"
    if out.exists():
        return out.read_text()
    from docling.document_converter import DocumentConverter
    t0 = time.time()
    md = DocumentConverter().convert(str(PAPERS / pdf)).document.export_to_markdown()
    TEXT_DIR.mkdir(parents=True, exist_ok=True)
    out.write_text(md)
    console.log(f"docling {slug}: {time.time() - t0:.0f}s, {len(md):,} chars")
    return md


def resolve(db, cid: int) -> int:
    """Follow canonical_id links set by pipeline.canon to the surviving concept."""
    while True:
        nxt = db.execute("SELECT canonical_id FROM concepts WHERE id=?", (cid,)).fetchone()[0]
        if not nxt:
            return cid
        cid = nxt


def concept_id(db, c: dict) -> int:
    name = c["name"].strip().lower()
    row = db.execute("SELECT id, aliases, canonical_id FROM concepts WHERE name=?", (name,)).fetchone()
    if row is not None and row["canonical_id"]:
        return resolve(db, row["canonical_id"])
    if row is None:
        cur = db.execute("INSERT INTO concepts (name, aliases, definition) VALUES (?,?,?)", (name, json.dumps(sorted(set(c["aliases"]))), c["definition"]))
        return cur.lastrowid
    aliases = sorted(set(json.loads(row["aliases"])) | set(c["aliases"]))
    db.execute("UPDATE concepts SET aliases=? WHERE id=?", (json.dumps(aliases), row["id"]))
    return row["id"]


def extract_item(db, item_id: int, meta: dict, md: str, model: str, feats: dict, prefetched=None) -> None:
    body = extract.prepare_text(md)
    h = extract.text_hash(body)
    row = db.execute("SELECT id, output_json FROM extractions WHERE text_sha256=? AND prompt_version=? AND model=?", (h, extract.PROMPT_VERSION, model)).fetchone()
    if row:
        ext_id, out = row["id"], json.loads(row["output_json"])
    else:
        if prefetched is None:
            console.log(f"LLM {meta['slug']} ({len(body):,} chars, {model}) ...")
            out, stats = extract.run_claude(extract.build_prompt(meta, body, feats), model=model)
        else:
            out, stats = prefetched
        cur = db.execute(
            "INSERT INTO extractions (item_slug, text_sha256, prompt_version, model, output_json, cost_usd, duration_s) VALUES (?,?,?,?,?,?,?)",
            (meta["slug"], h, extract.PROMPT_VERSION, model, json.dumps(out), stats["cost_usd"], stats["duration_s"]),
        )
        ext_id = cur.lastrowid
        db.commit()
        console.log(f"  done {stats['duration_s']}s ${stats['cost_usd']}")
    db.execute(
        """UPDATE items SET llm_summary=?, genre=?, diff_linguistic=?, diff_linguistic_why=?, diff_conceptual=?, diff_conceptual_why=?,
           teachability=?, teachability_why=?, research_orientation=?, research_orientation_why=?, extraction_id=? WHERE id=?""",
        (out["summary"], out["genre"], *[v for k in ("diff_linguistic", "diff_conceptual", "teachability", "research_orientation") for v in (out[k]["score"], out[k]["why"])], ext_id, item_id),
    )
    db.execute("DELETE FROM item_concepts WHERE item_id=?", (item_id,))
    ids = {}
    for c in out["concepts"]:
        cid = concept_id(db, c)
        ids[c["name"].strip().lower()] = cid
        db.execute("INSERT OR IGNORE INTO item_concepts VALUES (?,?,?,?,?)", (item_id, cid, c["role"], c["salience"], c["evidence"]))
    for c in out["concepts"]:
        for p in c["prereqs"]:
            src = ids.get(p.strip().lower())
            if src and src != ids[c["name"].strip().lower()]:
                db.execute("INSERT OR IGNORE INTO concept_prereqs (src_id, dst_id, confidence, source) VALUES (?,?,?, 'llm')", (src, ids[c["name"].strip().lower()], 0.5))


def embed_all(db) -> None:
    from . import embed
    items = db.execute("SELECT id, title, abstract, llm_summary FROM items WHERE id NOT IN (SELECT id FROM item_vec_qwen)").fetchall()
    if items:
        vq = embed.qwen([f"{r['title']}\n{r['abstract'] or ''}\n{r['llm_summary'] or ''}" for r in items])
        vs = embed.specter([r["title"] for r in items], [r["abstract"] for r in items])
        for r, a, b in zip(items, vq, vs):
            db.execute("INSERT INTO item_vec_qwen (id, embedding) VALUES (?,?)", (r["id"], a.tobytes()))
            db.execute("INSERT INTO item_vec_specter (id, embedding) VALUES (?,?)", (r["id"], b.tobytes()))
    cons = db.execute("SELECT id, name, definition FROM concepts WHERE id NOT IN (SELECT id FROM concept_vec_qwen)").fetchall()
    if cons:
        vc = embed.qwen([f"{r['name']}: {r['definition'] or ''}" for r in cons])
        for r, v in zip(cons, vc):
            db.execute("INSERT INTO concept_vec_qwen (id, embedding) VALUES (?,?)", (r["id"], v.tobytes()))
    console.log(f"embedded {len(items)} items, {len(cons)} concepts")


def citation_edges(db) -> None:
    db.execute("DELETE FROM item_edges WHERE type='cites'")
    db.execute("INSERT INTO item_edges (src_id, dst_id, type, weight) SELECT r.item_id, i.id, 'cites', 1.0 FROM item_refs r JOIN items i ON i.openalex = r.ref_openalex")


def report(db) -> None:
    t = Table(title="items", show_lines=True)
    for col in ("slug", "genre", "ling", "conc", "teach", "res", "FK", "eq/kw", "#intro/use/assume"):
        t.add_column(col)
    for r in db.execute("SELECT * FROM items ORDER BY year"):
        roles = {k: v for k, v in db.execute("SELECT role, count(*) FROM item_concepts WHERE item_id=? GROUP BY role", (r["id"],))}
        t.add_row(r["slug"], r["genre"], *[str(r[k]) for k in ("diff_linguistic", "diff_conceptual", "teachability", "research_orientation", "fk_grade", "equation_density")],
                  f"{roles.get('introduces', 0)}/{roles.get('uses', 0)}/{roles.get('assumes', 0)}")
    console.print(t)
    shared = db.execute(
        """SELECT c.name, group_concat(i.slug || ':' || ic.role, '  ') AS uses, count(*) n FROM item_concepts ic
           JOIN concepts c ON c.id=ic.concept_id JOIN items i ON i.id=ic.item_id GROUP BY c.id HAVING n>1 ORDER BY n DESC LIMIT 25""").fetchall()
    console.print("[bold]concepts shared across items (exact-name match; canonicalisation is Phase 2):")
    for r in shared:
        console.print(f"  {r['name']}: {r['uses']}")
    for r in db.execute("SELECT s.slug a, d.slug b FROM item_edges e JOIN items s ON s.id=e.src_id JOIN items d ON d.id=e.dst_id WHERE type='cites'"):
        console.print(f"  cites: {r['a']} -> {r['b']}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", help="comma-separated slugs")
    ap.add_argument("--model", default=extract.DEFAULT_MODEL)
    ap.add_argument("--skip-llm", action="store_true")
    ap.add_argument("--skip-embed", action="store_true")
    ap.add_argument("--jobs", type=int, default=4, help="parallel claude -p calls")
    args = ap.parse_args()
    manifest = json.loads((PAPERS / "manifest.json").read_text())
    if args.only:
        keep = set(args.only.split(","))
        manifest = [m for m in manifest if m["slug"] in keep]
    db = connect()
    work = []
    for m in manifest:
        item_id = upsert_item(db, m)
        md = to_markdown(m["slug"], m["pdf"])
        f = features.compute(md)
        db.execute(f"UPDATE items SET text_path=?, {', '.join(f'{k}=?' for k in f)} WHERE id=?", (f"{m['slug']}.md", *f.values(), item_id))
        db.commit()
        work.append((item_id, m, md, f))
    if not args.skip_llm:
        # Uncached items go to claude -p in parallel (no DB access in threads); results are stored in the main thread.
        todo = [w for w in work if not db.execute("SELECT 1 FROM extractions WHERE text_sha256=? AND prompt_version=? AND model=?",
                (extract.text_hash(extract.prepare_text(w[2])), extract.PROMPT_VERSION, args.model)).fetchone()]
        fetched = {}
        if todo:
            console.log(f"LLM extraction for {len(todo)} items, {args.jobs} at a time")
            with ThreadPoolExecutor(args.jobs) as pool:
                futs = {pool.submit(extract.run_claude, extract.build_prompt(m, extract.prepare_text(md), f), args.model): m["slug"] for _, m, md, f in todo}
                for fut in as_completed(futs):
                    slug = futs[fut]
                    try:
                        fetched[slug] = fut.result()
                        console.log(f"  {slug}: {fetched[slug][1]['duration_s']}s ${fetched[slug][1]['cost_usd']:.3f}")
                    except Exception as e:  # one bad item must not lose the others
                        console.log(f"  [red]{slug} failed: {e}")
        for item_id, m, md, f in work:
            if m["slug"] in fetched or not any(m["slug"] == t[1]["slug"] for t in todo):
                extract_item(db, item_id, m, md, args.model, f, fetched.get(m["slug"]))
                db.commit()
    citation_edges(db)
    if not args.skip_embed:
        embed_all(db)
    db.commit()
    report(db)


if __name__ == "__main__":
    main()
