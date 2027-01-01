# Phase 3 API contract (server ↔ web UI)

The Rust API serves the web client. The offline tests use a synthetic curriculum in `tests/demo.sql`.

## Server
- Binary `kg-server` (crate `server/`, axum + tokio + rusqlite bundled + tower-http).
- Args (env in brackets): `--db` [KG_DB] default `var/kg.db`; `--papers` [KG_PAPERS] default `var/papers`;
  `--text` [KG_TEXT] default `var/text` (the Docling markdown; `items.text_path` is relative to it); `--web` [KG_WEB] default `web/dist`; `--addr` [KG_ADDR] default `127.0.0.1:8790`. Bind localhost only.
- **S1:** `server/build.rs` sets `REQUIRED_SCHEMA` = highest `NNN` in `../migrations/NNN_*.sql` (1 if none). On start, if the DB's
  `PRAGMA user_version` < REQUIRED_SCHEMA, print `kg-server: DB schema v{x} is older than v{y}; run the pipeline (pipeline.db.migrate) first` and exit 2.
  A higher version only warns. The server never migrates or creates tables.
- The real DB has sqlite-vec `vec0` virtual tables. The server never touches them (no `SELECT *` over sqlite_master-driven loops).
- One `Mutex<rusqlite::Connection>` (busy_timeout 5 s, foreign_keys ON). The Python pipeline may write the same file; don't change the journal mode.
- Static: everything not under `/api/` is served from `--web` with SPA fallback to `index.html`. `sw.js` and `index.html` get
  `Cache-Control: no-cache`; hashed assets get long caching. gzip/br compression on.
- Errors: JSON `{"error": "..."}` with 400 (bad input), 404 (unknown id), 500.

## Definitions shared by several endpoints
- **Canonical concept:** follow `concepts.canonical_id` until NULL. POST bodies may pass any concept id; the server resolves it.
- **Status** of an item = `user_item_state.status`, or `unread` when there is no row.
- **Item prereq graph** = port of `pipeline/graph.py:item_graph`: `item_edges` type `prereq` with weight ≥ 0.25; for mutual pairs keep
  the heavier direction (on an exact tie keep the edge whose src has the lower id, which is what Python's iteration order does); then
  while a cycle exists remove its lightest edge (ties → the edge with the lowest (src, dst)). Must equal `tests/fixtures/expected-item-graph.json` (contract test).
  An item edge is **flagged** (drawn dashed) when weight < 0.5 (support is only "uses" overlap or a single weak link).
- **Concept edge flagged** = `concept_prereq_final.flagged`.
- **Knowledge derivation** (`user_concept_knowledge`, rebuilt from scratch after every state change, in one transaction):
  status `understood` → its `introduces` and `assumes` concepts = known, `uses` = partial; status `read` → `introduces`, `assumes` = partial.
  Other statuses contribute nothing. The higher level wins (known > partial); `via_item` = the item that gave it (lowest id on ties).
- **Owner level** L = mean `rank_conceptual` of items with status `understood` (0.25 when there are none).

## Next-read score (`GET /api/next`), first version; tune later, keep it explainable
Candidates: items whose status is `unread` or `reading` (optionally only those whose primary topic subfield = `subfield`).
For concept c: k(c) = 1 if known, 0.5 if partial, else 0.
- readiness = mean k(c) over the item's `assumes` concepts (1.0 if none)
- fit = exp(−3 · max(0, rank_conceptual − (L + 0.3)))
- teach = 0.3 + 0.7 · rank_teachability
- Greedy pick (MMR-style coverage): covered = concepts with k > 0. Repeat until `limit` (default 8) picks:
  new_i = item's `introduces` concepts not in covered; novelty = 1 − exp(−|new_i| / 3);
  score = teach · (0.2 + 0.8 · readiness) · novelty · fit; take the max (ties → lower id), then add its introduces to covered.
- Every pick carries its **why** (spec U3): the assumed concepts with their level, the new concepts it introduces, and a one-line `reason`
  built from the numbers, e.g. `"You know 3 of 4 concepts it assumes · introduces 5 new · very teachable"`.

## Endpoints
All responses JSON unless stated. Numbers in [0,1] are floats; ids are integers.

### `GET /api/meta`
`{"schema_required": 2, "db_user_version": 2, "items": 12, "concepts": 196, "concept_edges": 384, "subfields": ["Artificial Intelligence", ...], "genres": ["research", ...]}`
(concepts = canonical concepts used by at least one item.)

### `GET /api/graph/items`
```
{"nodes": [{"id", "slug", "title", "year", "genre", "subfield", "cluster", "rank_conceptual", "rank_teachability", "rank_linguistic",
            "status"}],
 "edges": [{"src", "dst", "kind": "prereq"|"similar", "weight", "flagged": bool}]}
```
`cluster` (items and concepts) is what the UI groups, labels and filters by. A subfield only counts as a cluster when it is the PRIMARY subfield of
>= 3 items. An item whose primary subfield is smaller gets its highest-scored other topic subfield that qualifies, else null (no cluster: a one-off subfield such as Molecular Biology never becomes a headline cluster); a
concept takes the most common cluster among its items (ties: alphabetical). `subfield` keeps the raw value.
prereq edges = the cleaned item prereq graph (direction prerequisite → dependant); similar edges = `item_edges` type `similar`
(undirected, flagged false). Every item is a node.

### `GET /api/graph/concepts`
```
{"nodes": [{"id", "name", "n_items", "difficulty", "level": "known"|"partial"|null, "wikidata_id", "subfield", "cluster", "aliases": [..]}],
 "edges": [{"src", "dst", "confidence", "sources", "flagged": bool}]}
```
Nodes = canonical concepts used by ≥ 1 item. `difficulty` = mean `rank_conceptual` of the items that introduce it (all items that
mention it when none introduce it). `subfield` = the primary-topic subfield (as in `/api/graph/items`) that is most common among the items mentioning the concept
(ties → alphabetical), or null. Edges = `concept_prereq_final`. `aliases` = the concept's alias strings (for the UI's type-ahead search). UI: colour = difficulty, size = n_items, clusters = `cluster` (defined under `/api/graph/items`).

### `GET /api/items/{id}`
```
{"id", "slug", "title", "authors": [..], "year", "venue", "url", "doi", "arxiv", "genre", "summary", "abstract", "pages", "has_pdf", "has_text",
 "scores": {"diff_conceptual": {"value", "why", "rank", "override"}, "teachability": {...}, "diff_linguistic": {...},
            "research_orientation": {"value", "why", "rank": null, "override"}},
 "topics": [{"topic", "subfield", "field", "score", "primary"}],
 "concepts": {"introduces": [{"id", "name", "salience", "evidence", "level"}], "uses": [...], "assumes": [...]},   // salience desc
 "before": [{"id", "title", "weight", "flagged"}],   // read these first (in-edges of the cleaned prereq graph)
 "after":  [{"id", "title", "weight", "flagged"}],   // this unlocks
 "similar": [{"id", "title", "weight"}],
 "state": {"status", "note", "updated_at"}}
```
rank for diff_conceptual/teachability/diff_linguistic = rank_conceptual/rank_teachability/rank_linguistic. `has_pdf` = the PDF file exists; `has_text` = the Docling markdown file exists (inside `--text`).

### `GET /api/items/{id}/pdf`
The PDF (`application/pdf`), honouring Range requests (tower-http `ServeFile`). Path = `--papers` / `items.pdf_path`; reject paths that
escape `--papers`. 404 when missing.

### `GET /api/items/{id}/text`
The Docling markdown of the paper (`text/markdown; charset=utf-8`), for the reader's Text mode. Path = `--text` / `items.text_path`; reject
paths that escape `--text`. 404 (JSON error) when the item is unknown, has no `text_path`, or the file is missing.

### `GET /api/concepts/{id}`
`{"id", "name", "aliases": [..], "definition", "wikidata_id", "wikipedia_url", "level", "items": {"introduces": [{"id","title"}], "uses": [...], "assumes": [...]},
  "prereqs": [{"id","name","confidence","flagged"}], "dependants": [...]}`. A merged id redirects to the canonical concept (same body, `id` = canonical).

### `GET /api/next?limit=8&subfield=...`
`{"level": 0.25, "picks": [{"item": {"id","title","year","genre","rank_conceptual","rank_teachability","status"}, "score", "readiness", "novelty", "fit",
  "why": {"assumes": [{"id","name","level": "known"|"partial"|"unknown"}], "introduces": [{"id","name"}], "reason": "..."}}]}`
`why.introduces` = the new concepts at pick time, top 5 by salience. `why.assumes` sorted known, partial, unknown.

### `GET /api/review-queue`
Reviewer disagreements the owner can settle (from `independent_reviews` where `verdict IS NOT NULL AND verdict != pipeline`, kinds
`prereq` and `merge`; `item_role` is not gold-able yet and is left out):
`{"items": [{"kind": "prereq"|"merge", "a": {"id","name"}, "b": {"id","name"}, "stratum", "pipeline": bool, "reviewer": bool, "note",
  "current": "solid"|"flagged"|"absent"|"merged"|"apart", "owner": null|bool}]}`. For prereq, a = prerequisite, b = dependant; `owner` = the
human row (confidence > 0 → true, 0 → false). For merge, `owner` = `gold_merges.same`. Undecided first, then by kind, a.id, b.id.
Names are each id's own name (merge rows show the two original spellings).

### `POST /api/items/{id}/state`  body `{"status": "read", "note"?: "..."}`
Upserts `user_item_state` (status, note, updated_at = now), rebuilds `user_concept_knowledge`.
→ `{"item_id", "status", "note", "updated_at", "knowledge": {"known": n, "partial": n}}`. 400 on an unknown status.

### `POST /api/items/{id}/override`  body `{"axis": "diff_conceptual"|"diff_linguistic"|"teachability"|"research_orientation", "value": 1..5 | null}`
Sets/clears `user_item_state.override_<axis>` (creating the row with status unread if needed). → the item's `scores` object.

### `POST /api/judgements/prereq`  body `{"src_id", "dst_id", "correct": bool}`
Gold row: upsert `concept_prereqs (src, dst, 'human', 0.99 if correct else 0, verified 1)` on canonical ids. Then mirror
`pipeline.prereqs.finalise` for that pair so the graph updates without a pipeline run: correct → upsert `concept_prereq_final` with
confidence max(existing, 0.99), `human` appended to sources, flagged 0; wrong → delete the final row. (Cycle check: if adding the edge
would create a cycle in concept_prereq_final, still store the gold row but don't add the final edge, and say so: `"applied": false`.)
→ `{"src_id", "dst_id", "correct", "applied": bool}`.

### `POST /api/judgements/merge`  body `{"a_id", "b_id", "same": bool}`
Upsert `gold_merges (a_id, b_id, same, 'owner')` with the ids as given (the reviewer row's ids). The server does not re-merge concepts;
the next `pipeline.canon` run is where merges change (Phase 5). → `{"a_id","b_id","same"}`.

### `POST /api/judgements/pair`  body `{"axis": "conceptual"|"teachability"|"linguistic", "a_id", "b_id", "winner_id": id | null}`
Insert into `item_pair_judgements` with source `owner`. winner must be a or b or null. → `{"id"}`. (UI for this is Phase 5; the endpoint exists now.)

## Gold → eval (spec S3)
`python -m pipeline.eval` reads: `concept_prereqs` source human (owner_prereq_precision), `gold_merges` (owner_merge_agreement),
`item_pair_judgements` (owner_pair_agreement), `user_item_state` overrides (owner_override_mae) and statuses (n_owner_status).

