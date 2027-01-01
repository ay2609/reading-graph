"""Concept canonicalisation and Wikidata linking.

    .venv/bin/python -m pipeline.canon [--merge] [--wikidata]   (default: both)

Merge: candidate pairs = cosine >= SIM (Qwen3 over "name: definition", top-K per concept) or alias/name overlap
-> Sonnet judge in batches (each pair judged once, kept in concept_judgements) -> union-find over "same" pairs
-> canonical = member used by most items. Merged concepts keep their row with canonical_id set; item_concepts
are moved to the canonical concept. pipeline.run resolves canonical_id, so re-runs stay merged.

Wikidata: OpenAlex concept-search candidates (with QIDs) per canonical concept -> Sonnet picks one or none.
"""
import argparse
import json
import re
import time

import httpx

import numpy as np
from rich.console import Console

from . import extract
from .db import connect

console = Console()
SIM, TOPK, BATCH = 0.80, 5, 60
# Wikidata linking uses a local copy of OpenAlex's 65k legacy concepts (pipeline.oaconcepts), each with a
# Wikidata QID. Keyless OpenAlex search has a small daily budget; direct Wikidata search 429s any User-Agent
# without contact info. The concept list stops at ~2022, so newer methods (PPO, behavior cloning) stay unlinked.


def norm(name: str) -> str:
    n = re.sub(r"[^a-z0-9]", "", name.lower())
    return n[:-1] if n.endswith("s") and len(n) > 4 else n


def live_concepts(db):
    return db.execute(
        """SELECT c.id, c.name, c.aliases, c.definition, v.embedding,
                  (SELECT count(DISTINCT item_id) FROM item_concepts ic WHERE ic.concept_id=c.id) AS n_items
           FROM concepts c JOIN concept_vec_qwen v ON v.id=c.id WHERE c.canonical_id IS NULL""").fetchall()


def candidate_pairs(rows) -> set[tuple[int, int]]:
    ids = [r["id"] for r in rows]
    X = np.stack([np.frombuffer(r["embedding"], dtype=np.float32) for r in rows])
    S = X @ X.T
    np.fill_diagonal(S, 0)
    pairs = set()
    for i in range(len(rows)):
        for j in np.argsort(-S[i])[:TOPK]:
            if S[i, j] >= SIM:
                pairs.add(tuple(sorted((ids[i], ids[j]))))
    keys = {}
    for r in rows:
        for k in {norm(r["name"]), *map(norm, json.loads(r["aliases"]))}:
            if k:
                keys.setdefault(k, set()).add(r["id"])
    for group in keys.values():
        g = sorted(group)
        pairs.update((a, b) for i, a in enumerate(g) for b in g[i + 1:])
    return pairs


JUDGE_SCHEMA = {
    "type": "object",
    "properties": {"decisions": {"type": "array", "items": {
        "type": "object",
        "properties": {"pair": {"type": "integer"}, "same": {"type": "boolean"}},
        "required": ["pair", "same"], "additionalProperties": False}}},
    "required": ["decisions"], "additionalProperties": False,
}
JUDGE_VERSION = "m2"  # m1 allowed general-vs-specific merges (Opus review: 30 % of merges disputed)
JUDGE_SYSTEM = """You deduplicate a concept vocabulary for a robotics/ML reading graph.
For each numbered pair decide whether the two entries name THE SAME concept, so they should become one node.
Merging is destructive and separate nodes can still be linked, so when in doubt answer same=false.
same=true ONLY for: synonyms, acronym vs expansion, singular/plural, spelling or word-order variants, and a name
with a purely redundant qualifier ("jacobian" / "jacobian matrix", "measurement residual" / "measurement innovation",
"bayes rule" / "bayes theorem").
same=false for everything else, including:
- method vs its variant or extension (kalman filter / extended kalman filter, ppo / trpo)
- general vs specific instance (attention mechanism / self-attention, markov process / markov chain,
  positional encoding / sinusoidal position embedding, rotation group / so(3), imitation learning / behavior cloning)
- technique vs its data structure or component (experience replay / replay buffer, kalman filter / kalman gain)
- a field vs an object it studies (sparse linear algebra / sparse matrix)
- a comparison of approaches vs one of them (direct vs feature-based methods / direct methods)
- a concept vs its training, tuning or implementation (visual encoder / end-to-end training of the visual encoder)
- broader vs narrower representations (occupancy map / occupancy grid), related things, opposites.
Answer every pair."""


def judge(db, rows, pairs) -> int:
    by_id = {r["id"]: r for r in rows}
    done = {(a, b) for a, b in db.execute("SELECT a_id, b_id FROM concept_judgements")}
    todo = sorted(p for p in pairs if p not in done)
    console.log(f"{len(pairs)} candidate pairs, {len(todo)} to judge")
    for k in range(0, len(todo), BATCH):
        chunk = todo[k:k + BATCH]
        lines = []
        for n, (a, b) in enumerate(chunk):
            ra, rb = by_id[a], by_id[b]
            lines.append(f"{n}. A: {ra['name']} — {ra['definition']}\n   B: {rb['name']} — {rb['definition']}")
        out, stats = extract.claude_json("\n".join(lines), JUDGE_SCHEMA, JUDGE_SYSTEM)
        got = {d["pair"]: d["same"] for d in out["decisions"]}
        for n, (a, b) in enumerate(chunk):
            if n in got:
                db.execute("INSERT OR REPLACE INTO concept_judgements VALUES (?,?,?)", (a, b, int(got[n])))
        db.commit()
        console.log(f"  judged {len(got)}/{len(chunk)} (${stats['cost_usd']:.3f}), same={sum(got.values())}")
    return len(todo)


def merge(db) -> None:
    rows = live_concepts(db)
    judge(db, rows, candidate_pairs(rows))
    live = {r["id"]: r for r in rows}
    parent = {i: i for i in live}

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for a, b in db.execute("SELECT a_id, b_id FROM concept_judgements WHERE same=1"):
        if a in live and b in live:
            parent[find(a)] = find(b)
    groups = {}
    for i in live:
        groups.setdefault(find(i), []).append(i)
    merged = 0
    for members in groups.values():
        if len(members) < 2:
            continue
        keep = max(members, key=lambda i: (live[i]["n_items"], -len(live[i]["name"])))
        aliases = set()
        for i in members:
            aliases |= set(json.loads(live[i]["aliases"])) | {live[i]["name"]}
        aliases.discard(live[keep]["name"])
        db.execute("UPDATE concepts SET aliases=? WHERE id=?", (json.dumps(sorted(aliases)), keep))
        for i in members:
            if i == keep:
                continue
            db.execute("UPDATE concepts SET canonical_id=? WHERE id=?", (keep, i))
            # move item roles; on a (item, role) clash keep the canonical's row
            db.execute("INSERT OR IGNORE INTO item_concepts SELECT item_id, ?, role, salience, evidence FROM item_concepts WHERE concept_id=?", (keep, i))
            db.execute("DELETE FROM item_concepts WHERE concept_id=?", (i,))
            for col, other in (("src_id", "dst_id"), ("dst_id", "src_id")):
                db.execute(f"INSERT OR IGNORE INTO concept_prereqs SELECT {'?, dst_id' if col == 'src_id' else 'src_id, ?'}, confidence, source, verified FROM concept_prereqs WHERE {col}=?", (keep, i))
                db.execute(f"DELETE FROM concept_prereqs WHERE {col}=?", (i,))
            merged += 1
        console.log(f"  merged into '{live[keep]['name']}': {', '.join(live[i]['name'] for i in members if i != keep)}")
    db.execute("DELETE FROM concept_prereqs WHERE src_id=dst_id")
    db.commit()
    console.log(f"merged {merged} concepts; {db.execute('SELECT count(*) FROM concepts WHERE canonical_id IS NULL').fetchone()[0]} canonical remain")


LINK_SCHEMA = {
    "type": "object",
    "properties": {"links": {"type": "array", "items": {
        "type": "object",
        "properties": {"concept": {"type": "integer"}, "qid": {"type": ["string", "null"]}},
        "required": ["concept", "qid"], "additionalProperties": False}}},
    "required": ["links"], "additionalProperties": False,
}
LINK_SYSTEM = """Link concepts from a robotics/ML reading graph to Wikidata (candidates come from OpenAlex's concept index). For each numbered concept pick the QID of
the candidate that denotes exactly that concept (or its standard broader name when the concept is a plain synonym).
Use null when no candidate matches: never pick a person, paper, software package, company, film or a different
concept with a similar name. Answer every concept."""


def wikidata(db, batch: int = 25) -> None:
    from . import oaconcepts
    oa = oaconcepts.connect()
    rows = db.execute("""SELECT c.id, c.name, c.definition, v.embedding FROM concepts c JOIN concept_vec_qwen v ON v.id=c.id
                         WHERE c.canonical_id IS NULL AND c.wikidata_checked=0""").fetchall()
    console.log(f"wikidata: {len(rows)} concepts to link (local OpenAlex concept index)")
    for k in range(0, len(rows), batch):
        chunk = rows[k:k + batch]
        cands, lines = {}, []
        for n, r in enumerate(chunk):
            cs = oaconcepts.candidates(oa, r["name"], np.frombuffer(r["embedding"], dtype=np.float32))
            cands[n] = {}
            for c in cs:  # several OpenAlex concepts can share a QID; keep the best-ranked one's label
                cands[n].setdefault(c["qid"], c)
            opts = "; ".join(f"{c['qid']} = {c['name']} ({c['description']})" for c in cs)
            lines.append(f"{n}. {r['name']} — {r['definition']}\n   candidates: {opts}")
        out, stats = extract.claude_json("\n".join(lines), LINK_SCHEMA, LINK_SYSTEM)
        picks = {d["concept"]: d["qid"] for d in out["links"]}
        linked = 0
        for n, r in enumerate(chunk):
            q = picks.get(n)
            c = cands[n].get(q) if q else None
            linked += c is not None
            db.execute("UPDATE concepts SET wikidata_id=?, wikidata_label=?, wikidata_desc=?, wikipedia_url=?, wikidata_checked=1 WHERE id=?",
                       (q if c else None, c["name"] if c else None, c["description"] if c else None, c["wikipedia"] if c else None, r["id"]))
        db.commit()
        console.log(f"  linked {linked}/{len(chunk)} (${stats['cost_usd']:.3f})")


WIKIDATA_UA = {"User-Agent": "knowledge-graph-poc/0.1 python-httpx"}


def wd_get(client, params: dict) -> dict:
    for attempt in range(5):
        r = client.get("https://www.wikidata.org/w/api.php", params={**params, "format": "json"})
        if r.status_code == 429:
            time.sleep(int(r.headers.get("retry-after", 5 * 2 ** attempt)))
            continue
        r.raise_for_status()
        return r.json()
    raise RuntimeError("wikidata: still rate-limited after 5 tries")


def wikidata_api(db, batch: int = 25) -> None:
    """Second pass for concepts the OpenAlex index couldn't link: live Wikidata search. wikidata_checked=2 marks done."""
    rows = db.execute("SELECT id, name, definition FROM concepts WHERE canonical_id IS NULL AND wikidata_id IS NULL AND wikidata_checked=1").fetchall()
    console.log(f"wikidata api: {len(rows)} unlinked concepts")
    client = httpx.Client(headers=WIKIDATA_UA, timeout=30)
    for k in range(0, len(rows), batch):
        chunk = rows[k:k + batch]
        cands, lines = {}, []
        for n, r in enumerate(chunk):
            res = wd_get(client, {"action": "wbsearchentities", "search": r["name"], "language": "en", "limit": 6})
            cands[n] = {}
            for c in res.get("search", []):
                cands[n].setdefault(c["id"], (c.get("label", ""), c.get("description", "")))
            opts = "; ".join(f"{q} = {l} ({d})" for q, (l, d) in cands[n].items()) or "(no candidates)"
            lines.append(f"{n}. {r['name']} — {r['definition']}\n   candidates: {opts}")
            time.sleep(0.5)
        if any(cands.values()):
            out, stats = extract.claude_json("\n".join(lines), LINK_SCHEMA, LINK_SYSTEM.replace("candidates come from OpenAlex's concept index", "candidates come from Wikidata search"))
            picks = {d["concept"]: d["qid"] for d in out["links"]}
        else:
            picks, stats = {}, {"cost_usd": 0}
        chosen = {n: q for n, q in picks.items() if q and q in cands.get(n, {})}
        urls = {}
        if chosen:
            ent = wd_get(client, {"action": "wbgetentities", "ids": "|".join(set(chosen.values())), "props": "sitelinks/urls", "sitefilter": "enwiki"})
            urls = {q: e.get("sitelinks", {}).get("enwiki", {}).get("url") for q, e in ent.get("entities", {}).items()}
        for n, r in enumerate(chunk):
            q = chosen.get(n)
            label, desc = cands[n][q] if q else (None, None)
            db.execute("UPDATE concepts SET wikidata_id=?, wikidata_label=?, wikidata_desc=?, wikipedia_url=?, wikidata_checked=2 WHERE id=?",
                       (q, label, desc, urls.get(q), r["id"]))
        db.commit()
        console.log(f"  linked {len(chosen)}/{len(chunk)} (${stats['cost_usd']:.3f})")


def rebuild_merges(db) -> None:
    """Re-judge every 'same' pair with the current JUDGE_VERSION prompt, then undo ALL merges so they can be redone
    cleanly. Afterwards run: pipeline.run (restores item_concepts, aliases and per-item prereqs from the extraction
    cache), pipeline.canon --merge, pipeline.prereqs. `make rebuild-merges` does the sequence."""
    rows = db.execute("""SELECT j.a_id, j.b_id, a.name an, a.definition ad, b.name bn, b.definition bd FROM concept_judgements j
                         JOIN concepts a ON a.id=j.a_id JOIN concepts b ON b.id=j.b_id WHERE j.same=1""").fetchall()
    console.log(f"re-judging {len(rows)} 'same' pairs with {JUDGE_VERSION}")
    flipped = 0
    for k in range(0, len(rows), BATCH):
        chunk = rows[k:k + BATCH]
        lines = [f"{n}. A: {r['an']} — {r['ad']}\n   B: {r['bn']} — {r['bd']}" for n, r in enumerate(chunk)]
        out, stats = extract.claude_json("\n".join(lines), JUDGE_SCHEMA, JUDGE_SYSTEM)
        for d in out["decisions"]:
            if 0 <= d["pair"] < len(chunk) and not d["same"]:
                r = chunk[d["pair"]]
                db.execute("UPDATE concept_judgements SET same=0 WHERE a_id=? AND b_id=?", (r["a_id"], r["b_id"]))
                flipped += 1
                console.log(f"  now distinct: {r['an']} / {r['bn']}")
    db.execute("UPDATE concepts SET canonical_id=NULL, aliases='[]'")
    db.execute("DELETE FROM concept_prereqs WHERE source='llm'")  # re-derived from the extraction cache by pipeline.run
    db.execute("INSERT OR REPLACE INTO pipeline_state VALUES ('merge_judge_version', ?)", (JUDGE_VERSION,))
    db.commit()
    console.log(f"{flipped} pairs flipped to distinct; all merges undone. Now: pipeline.run, pipeline.canon --merge, pipeline.prereqs")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--merge", action="store_true")
    ap.add_argument("--wikidata", action="store_true")
    ap.add_argument("--wikidata-api", action="store_true", help="second pass via live Wikidata search")
    ap.add_argument("--rebuild-merges", action="store_true", help="re-judge merges with the current prompt and undo all merges")
    a = ap.parse_args()
    db = connect()
    if a.rebuild_merges:
        return rebuild_merges(db)
    both = not (a.merge or a.wikidata or a.wikidata_api)
    if a.merge or both:
        merge(db)
    if a.wikidata or both:
        wikidata(db)
    if a.wikidata_api or both:
        wikidata_api(db)


if __name__ == "__main__":
    main()
