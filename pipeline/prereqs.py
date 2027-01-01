"""Prerequisite edges between canonical concepts, then item-level "read A before B" and similarity edges.

    .venv/bin/python -m pipeline.prereqs [--no-llm]

Proposals (needed for an edge to exist):
  llm         per-item extraction prereqs (already in concept_prereqs)
  llm-global  one cross-library pass: each target concept vs ~16 candidates (embedding neighbours + concepts
              assumed next to it), Sonnet picks the DIRECT prerequisites (high/medium). Cached in concept_prereqs.
Confirmation (only adjusts confidence):
  roles       some item assumes A and introduces B
  refd        co-occurrence asymmetry (B's items mention A more than A's mention B) + citation direction
Final confidence = noisy-OR of the evidence, damped by strong reverse RefD; flagged when < FLAG or single-source.
Cycles are broken by dropping the weakest edge. Results: concept_prereq_final, item_edges (prereq, similar).
"""
import argparse
import json
from collections import defaultdict

import networkx as nx
import numpy as np
from rich.console import Console

from . import extract
from .db import connect

console = Console()
FLAG = 0.6
P = {"llm": 0.5, "llm-global-high": 0.7, "llm-global-medium": 0.45, "human": 0.99}

GLOBAL_SCHEMA = {
    "type": "object",
    "properties": {"targets": {"type": "array", "items": {
        "type": "object",
        "properties": {
            "target": {"type": "integer"},
            "prereqs": {"type": "array", "items": {
                "type": "object",
                "properties": {"candidate": {"type": "integer"}, "strength": {"enum": ["high", "medium"]}},
                "required": ["candidate", "strength"], "additionalProperties": False}},
        },
        "required": ["target", "prereqs"], "additionalProperties": False}}},
    "required": ["targets"], "additionalProperties": False,
}
GLOBAL_SYSTEM = """You build a prerequisite graph for a robotics/ML reading library.
For each numbered TARGET concept, choose which of its numbered CANDIDATES are DIRECT prerequisites: things a
learner must understand before they can understand the target (e.g. "gaussian distribution" before "kalman
filter"; "policy gradient" before "proximal policy optimization"). Not prerequisites: related or sibling
concepts, applications of the target, things the target is a prerequisite FOR, or remote background that is
only indirectly needed (skip "calculus" for "kalman filter" if "gaussian distribution" is the direct step).
strength high = standard textbook ordering; medium = usually helpful first. Most targets have 0-4 prerequisites."""


def canonical(db):
    rows = db.execute("""SELECT c.id, c.name, c.definition, v.embedding FROM concepts c JOIN concept_vec_qwen v ON v.id=c.id
                         WHERE c.canonical_id IS NULL AND c.id IN (SELECT concept_id FROM item_concepts)""").fetchall()
    return rows, np.stack([np.frombuffer(r["embedding"], dtype=np.float32) for r in rows])


def roles_pairs(db) -> dict:
    counts = defaultdict(int)
    for a, b in db.execute("""SELECT x.concept_id, y.concept_id FROM item_concepts x JOIN item_concepts y
                              ON x.item_id=y.item_id AND x.role='assumes' AND y.role='introduces' AND x.concept_id!=y.concept_id"""):
        counts[(a, b)] += 1
    return counts


def llm_global(db, rows, X, batch: int = 12) -> None:
    done = {r[0] for r in db.execute("SELECT DISTINCT dst_id FROM concept_prereqs WHERE source='llm-global'")}
    # targets already asked (including ones that got no prereqs), so re-runs only ask about new concepts
    row = db.execute("SELECT value FROM pipeline_state WHERE key='llm_global_checked'").fetchone()
    checked = set(json.loads(row[0])) if row else set()
    idx = {r["id"]: i for i, r in enumerate(rows)}
    assumed_with = defaultdict(set)
    for (a, b), _ in roles_pairs(db).items():
        assumed_with[b].add(a)
    S = X @ X.T
    np.fill_diagonal(S, -1)
    targets = [r for r in rows if r["id"] not in done and r["id"] not in checked]
    console.log(f"llm-global: {len(targets)} target concepts")
    for k in range(0, len(targets), batch):
        chunk = targets[k:k + batch]
        lines, cand_ids = [], {}
        for n, r in enumerate(chunk):
            i = idx[r["id"]]
            cands = [rows[j]["id"] for j in np.argsort(-S[i])[:10]]
            cands += [c for c in sorted(assumed_with[r["id"]], key=lambda c: -S[i, idx[c]] if c in idx else 0) if c in idx and c not in cands][:6]
            cand_ids[n] = cands
            opts = "\n".join(f"     {m}. {rows[idx[c]]['name']} — {rows[idx[c]]['definition']}" for m, c in enumerate(cands))
            lines.append(f"TARGET {n}. {r['name']} — {r['definition']}\n   CANDIDATES:\n{opts}")
        out, stats = extract.claude_json("\n".join(lines), GLOBAL_SCHEMA, GLOBAL_SYSTEM)
        added = 0
        for t in out["targets"]:
            if t["target"] not in cand_ids:
                continue
            dst = chunk[t["target"]]["id"]
            for p in t["prereqs"]:
                if 0 <= p["candidate"] < len(cand_ids[t["target"]]):
                    src = cand_ids[t["target"]][p["candidate"]]
                    db.execute("INSERT OR REPLACE INTO concept_prereqs (src_id, dst_id, confidence, source) VALUES (?,?,?,'llm-global')",
                               (src, dst, P[f"llm-global-{p['strength']}"]))
                    added += 1
        checked |= {r["id"] for r in chunk}
        db.execute("INSERT OR REPLACE INTO pipeline_state VALUES ('llm_global_checked', ?)", (json.dumps(sorted(checked)),))
        db.commit()
        console.log(f"  {k + len(chunk)}/{len(targets)}: +{added} edges (${stats['cost_usd']:.3f})")


def refd(db):
    """Signed RefD-style score per ordered pair: > 0 means src looks like a prerequisite of dst."""
    items_of = defaultdict(set)
    for item, c in db.execute("SELECT item_id, concept_id FROM item_concepts"):
        items_of[c].add(item)
    intro_of = defaultdict(set)
    for item, c in db.execute("SELECT item_id, concept_id FROM item_concepts WHERE role='introduces'"):
        intro_of[c].add(item)
    cites = {(s, d) for s, d in db.execute("SELECT src_id, dst_id FROM item_edges WHERE type='cites'")}

    def score(a, b):
        ia, ib = items_of[a], items_of[b]
        if not ia or not ib:
            return 0.0
        both = len(ia & ib)
        cooc = both / len(ib) - both / len(ia)
        fwd = sum((x, y) in cites for x in items_of[b] for y in intro_of[a])
        rev = sum((x, y) in cites for x in items_of[a] for y in intro_of[b])
        cit = (fwd - rev) / max(fwd + rev, 1)
        return 0.6 * cooc + 0.4 * cit
    return score


def finalise(db) -> None:
    ev = defaultdict(dict)
    for s, d, conf, src in db.execute("SELECT src_id, dst_id, confidence, source FROM concept_prereqs WHERE source IN ('llm','llm-global','human')"):
        ev[(s, d)][src] = conf if src == "human" else max(conf or P.get(src, 0.5), ev[(s, d)].get(src, 0))
    roles = roles_pairs(db)
    score = refd(db)
    db.execute("DELETE FROM concept_prereqs WHERE source IN ('roles','refd')")
    G = nx.DiGraph()
    for (s, d), e in ev.items():
        probs = list(e.values())
        if roles.get((s, d)):
            e["roles"] = min(0.15 * roles[(s, d)], 0.4)
            probs.append(e["roles"])
            db.execute("INSERT INTO concept_prereqs (src_id, dst_id, confidence, source) VALUES (?,?,?,'roles')", (s, d, e["roles"]))
        r = score(s, d)
        if r > 0.1:
            e["refd"] = round(0.4 * r, 3)
            probs.append(e["refd"])
            db.execute("INSERT INTO concept_prereqs (src_id, dst_id, confidence, source) VALUES (?,?,?,'refd')", (s, d, e["refd"]))
        conf = 1 - np.prod([1 - p for p in probs])
        if r < -0.3:
            conf *= 0.7
        if "human" in e:  # owner decision overrides everything; confidence 0 = rejected edge
            if e["human"] == 0:
                continue
            conf = 0.99
        G.add_edge(s, d, confidence=float(conf), sources=",".join(sorted(e)))
    # opposite pairs: keep the stronger direction
    for s, d in list(G.edges):
        if G.has_edge(d, s) and G.has_edge(s, d):
            weaker = (s, d) if G[s][d]["confidence"] < G[d][s]["confidence"] else (d, s)
            G.remove_edge(*weaker)
    dropped = 0
    while True:
        try:
            cyc = nx.find_cycle(G)
        except nx.NetworkXNoCycle:
            break
        G.remove_edge(*min(cyc, key=lambda e: G[e[0]][e[1]]["confidence"])[:2])
        dropped += 1
    db.execute("DELETE FROM concept_prereq_final")
    for s, d, a in G.edges(data=True):
        flagged = int((a["confidence"] < FLAG or "," not in a["sources"]) and "human" not in a["sources"])
        db.execute("INSERT INTO concept_prereq_final VALUES (?,?,?,?,?)", (s, d, round(a["confidence"], 3), a["sources"], flagged))
    db.commit()
    n, f = db.execute("SELECT count(*), sum(flagged) FROM concept_prereq_final").fetchone()
    console.log(f"final prereq edges: {n} ({f} flagged), {dropped} dropped to break cycles")


def item_edges(db) -> None:
    db.execute("DELETE FROM item_edges WHERE type IN ('prereq','similar')")
    # A before B: A introduces X, B assumes X (or uses it centrally without teaching it, at half weight) and does not
    # introduce it itself. Weight = salience-weighted concept count.
    db.execute("""INSERT INTO item_edges (src_id, dst_id, type, weight)
        SELECT a.item_id, b.item_id, 'prereq',
               round(sum(coalesce(a.salience,0.5) * coalesce(b.salience,0.5) * (CASE b.role WHEN 'assumes' THEN 1.0 ELSE 0.5 END)), 3)
        FROM item_concepts a JOIN item_concepts b ON a.concept_id=b.concept_id AND a.item_id!=b.item_id
        WHERE a.role='introduces' AND b.role IN ('assumes','uses')
          AND NOT EXISTS (SELECT 1 FROM item_concepts z WHERE z.item_id=b.item_id AND z.concept_id=b.concept_id AND z.role='introduces')
        GROUP BY a.item_id, b.item_id""")
    rows = db.execute("SELECT id, embedding FROM item_vec_qwen").fetchall()
    if rows:
        ids = [r[0] for r in rows]
        X = np.stack([np.frombuffer(r[1], dtype=np.float32) for r in rows])
        S = X @ X.T
        np.fill_diagonal(S, -1)
        for i, a in enumerate(ids):
            for j in np.argsort(-S[i])[:3]:
                if S[i, j] >= 0.6:
                    db.execute("INSERT OR IGNORE INTO item_edges VALUES (?,?,'similar',?)", (a, ids[j], round(float(S[i, j]), 3)))
    db.commit()
    console.log("item edges: " + ", ".join(f"{t}={n}" for t, n in db.execute("SELECT type, count(*) FROM item_edges GROUP BY type")))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-llm", action="store_true")
    a = ap.parse_args()
    db = connect()
    if not a.no_llm:
        rows, X = canonical(db)
        llm_global(db, rows, X)
    finalise(db)
    item_edges(db)


if __name__ == "__main__":
    main()
