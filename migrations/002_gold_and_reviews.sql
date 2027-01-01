-- 002: tables for validation. Gold judgements (owner or owner-approved) and independent-model reviews.

-- Pairwise item judgements: "which is easier / better to learn from". Filled by the app's pairwise mode (Phase 5)
-- and any owner answers in chat. The yardstick for the rank_* and absolute scores.
CREATE TABLE IF NOT EXISTS item_pair_judgements (
  id         INTEGER PRIMARY KEY,
  axis       TEXT NOT NULL CHECK (axis IN ('conceptual','teachability','linguistic')),
  a_id       INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  b_id       INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  winner_id  INTEGER REFERENCES items(id),          -- the item with MORE of the axis; NULL = can't tell
  source     TEXT NOT NULL CHECK (source IN ('owner','owner-approved')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Concept merge decisions by the owner (prereq decisions live in concept_prereqs with source 'human').
CREATE TABLE IF NOT EXISTS gold_merges (
  a_id   INTEGER NOT NULL REFERENCES concepts(id),
  b_id   INTEGER NOT NULL REFERENCES concepts(id),
  same   INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('owner','owner-approved')),
  PRIMARY KEY (a_id, b_id)
);

-- A second model re-judges a stratified sample of pipeline decisions (pipeline.review). It is not gold: where it
-- disagrees with the pipeline, the item goes into the owner's review queue.
CREATE TABLE IF NOT EXISTS independent_reviews (
  kind        TEXT NOT NULL CHECK (kind IN ('prereq','merge','item_role')),
  a_id        INTEGER NOT NULL,
  b_id        INTEGER NOT NULL,
  stratum     TEXT NOT NULL,          -- e.g. prereq-solid, prereq-flagged, merge-same, merge-distinct
  pipeline    INTEGER NOT NULL,       -- pipeline's verdict at sampling time (1 = edge/merge holds)
  verdict     INTEGER,                -- reviewer's verdict
  note        TEXT,
  model       TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (kind, a_id, b_id, model)
);
