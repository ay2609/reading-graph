-- knowledge-graph schema. Single source of truth: the Python pipeline and the Rust server both read this.
-- Vector tables (sqlite-vec) are created by the pipeline in pipeline/db.py because they need the extension loaded.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  doi           TEXT,
  arxiv         TEXT,
  openalex      TEXT,
  s2            TEXT,
  title         TEXT NOT NULL,
  authors       TEXT NOT NULL DEFAULT '[]',   -- JSON array of names
  year          INTEGER,
  venue         TEXT,
  kind          TEXT NOT NULL DEFAULT 'paper' CHECK (kind IN ('paper','article','thread','video')),
  url           TEXT,
  pdf_path      TEXT,                          -- relative to var/papers/
  pdf_sha256    TEXT,
  text_path     TEXT,                          -- relative to var/text/
  pages         INTEGER,
  abstract      TEXT,
  cited_by_count INTEGER,
  -- LLM extraction (latest accepted run; full raw output in extractions)
  llm_summary   TEXT,
  genre         TEXT,
  diff_linguistic      INTEGER, diff_linguistic_why      TEXT,
  diff_conceptual      INTEGER, diff_conceptual_why      TEXT,
  teachability         INTEGER, teachability_why         TEXT,
  research_orientation INTEGER, research_orientation_why TEXT,
  -- formula features (computed from text, no LLM)
  fk_grade        REAL,
  equation_density REAL,   -- display/inline equations per 1000 words
  code_density     REAL,   -- code/algorithm blocks per 1000 words
  rare_term_density REAL,  -- share of words outside a common-English list
  word_count      INTEGER,
  -- within-library percentiles (0 = least, 1 = most) from listwise LLM ranking, averaged over shuffles (pipeline.rank)
  rank_conceptual REAL, rank_teachability REAL, rank_linguistic REAL,
  extraction_id   INTEGER REFERENCES extractions(id),
  added_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every LLM run, cached by (text hash, prompt version, model). Raw JSON kept so re-parsing never needs a re-run.
CREATE TABLE IF NOT EXISTS extractions (
  id             INTEGER PRIMARY KEY,
  item_slug      TEXT NOT NULL,
  text_sha256    TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model          TEXT NOT NULL,
  output_json    TEXT NOT NULL,
  cost_usd       REAL,
  duration_s     REAL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (text_sha256, prompt_version, model)
);

CREATE TABLE IF NOT EXISTS concepts (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,          -- canonical, lowercase
  aliases       TEXT NOT NULL DEFAULT '[]',    -- JSON array
  definition    TEXT,
  wikidata_id   TEXT,
  wikipedia_url TEXT,
  wikidata_label TEXT, wikidata_desc TEXT,
  wikidata_checked INTEGER NOT NULL DEFAULT 0,   -- 1 once the linker has looked (wikidata_id may stay NULL)
  canonical_id  INTEGER REFERENCES concepts(id) -- set when merged into another concept (pipeline.canon)
);

-- Merge-judge decisions, so each candidate pair is judged once.
CREATE TABLE IF NOT EXISTS concept_judgements (
  a_id INTEGER NOT NULL REFERENCES concepts(id),
  b_id INTEGER NOT NULL REFERENCES concepts(id),
  same INTEGER NOT NULL,
  PRIMARY KEY (a_id, b_id)
);

CREATE TABLE IF NOT EXISTS item_concepts (
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  concept_id INTEGER NOT NULL REFERENCES concepts(id),
  role       TEXT NOT NULL CHECK (role IN ('introduces','uses','assumes')),
  salience   REAL,            -- 0..1, how central to the item
  evidence   TEXT,            -- short quote or pointer
  PRIMARY KEY (item_id, concept_id, role)
);

CREATE TABLE IF NOT EXISTS concept_prereqs (
  src_id     INTEGER NOT NULL REFERENCES concepts(id),  -- prerequisite
  dst_id     INTEGER NOT NULL REFERENCES concepts(id),  -- dependant
  confidence REAL,
  -- llm: within one item's extraction; llm-global: cross-library pass over canonical concepts;
  -- roles: an item assumes src and introduces dst; refd: co-occurrence/citation asymmetry; human: owner.
  source     TEXT NOT NULL CHECK (source IN ('llm','llm-global','roles','refd','definition-order','human')),
  verified   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (src_id, dst_id, source)
);

-- Evidence from concept_prereqs combined into one edge per pair (pipeline.prereqs). Cycles removed. Rebuilt each run.
CREATE TABLE IF NOT EXISTS concept_prereq_final (
  src_id     INTEGER NOT NULL REFERENCES concepts(id),
  dst_id     INTEGER NOT NULL REFERENCES concepts(id),
  confidence REAL NOT NULL,
  sources    TEXT NOT NULL,             -- comma list of supporting sources
  flagged    INTEGER NOT NULL DEFAULT 0, -- low confidence: show dashed, ask the owner
  PRIMARY KEY (src_id, dst_id)
);

CREATE TABLE IF NOT EXISTS item_edges (
  src_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  dst_id  INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  type    TEXT NOT NULL CHECK (type IN ('cites','extends','surveys','applies','contradicts','similar','prereq')),
  weight  REAL,
  PRIMARY KEY (src_id, dst_id, type)
);

CREATE TABLE IF NOT EXISTS item_topics (
  item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  topic_id   TEXT NOT NULL,   -- OpenAlex T...
  topic      TEXT NOT NULL,
  subfield   TEXT, field TEXT, domain TEXT,
  score      REAL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, topic_id)
);

-- OpenAlex referenced_works kept raw so citation edges can be rebuilt as the library grows.
CREATE TABLE IF NOT EXISTS item_refs (
  item_id       INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  ref_openalex  TEXT NOT NULL,
  PRIMARY KEY (item_id, ref_openalex)
);

CREATE TABLE IF NOT EXISTS user_item_state (
  item_id    INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  status     TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread','reading','read','understood','too_hard')),
  note       TEXT,
  override_diff_linguistic INTEGER, override_diff_conceptual INTEGER,
  override_teachability INTEGER, override_research_orientation INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Derived from user_item_state; rebuilt, never edited by hand.
CREATE TABLE IF NOT EXISTS user_concept_knowledge (
  concept_id INTEGER PRIMARY KEY REFERENCES concepts(id),
  level      TEXT NOT NULL CHECK (level IN ('known','partial')),
  via_item   INTEGER REFERENCES items(id)
);

CREATE INDEX IF NOT EXISTS idx_item_concepts_concept ON item_concepts(concept_id);
CREATE INDEX IF NOT EXISTS idx_item_edges_dst ON item_edges(dst_id);

-- Small bookkeeping values for idempotent pipeline steps (e.g. which concepts the global prereq pass has seen).
CREATE TABLE IF NOT EXISTS pipeline_state (key TEXT PRIMARY KEY, value TEXT);
