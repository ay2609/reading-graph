"""Quality metrics against gold (owner) and the independent reviewer, with a regression check.

    .venv/bin/python -m pipeline.eval                    print metrics, append to var/eval-history.jsonl
    .venv/bin/python -m pipeline.eval --check            exit 1 if worse than eval/baseline.json (tolerance TOL)
    .venv/bin/python -m pipeline.eval --update-baseline  accept the current numbers as the new baseline

Everything is computed against the LIVE pipeline state, so a fix that unmerges a pair or drops an edge shows up
here without re-running the reviewer. Precision numbers carry their sample size (n); small n means wide error bars.
"""
import argparse
import json
import sys
import time
from pathlib import Path

from .db import ROOT, VAR, connect

BASELINE = ROOT / "eval" / "baseline.json"
TOL = 0.05          # allowed drop for precision-style metrics before --check fails
HIGHER_IS_BETTER = ("prereq_precision_solid", "prereq_precision_flagged", "merge_precision", "role_accuracy", "owner_merge_agreement",
                    "owner_prereq_precision", "owner_pair_agreement", "wikidata_share", "solid_edges")
LOWER_IS_BETTER = ("missed_merge_rate", "reviewer_ok_on_dropped_edges")


def edge_state(db, s, d) -> str:
    row = db.execute("SELECT flagged, sources FROM concept_prereq_final WHERE src_id=? AND dst_id=?", (s, d)).fetchone()
    if row is None:
        return "absent"
    return "flagged" if row[0] else "solid"


def resolve(db, c):
    while True:
        nxt = db.execute("SELECT canonical_id FROM concepts WHERE id=?", (c,)).fetchone()
        if not nxt or not nxt[0]:
            return c
        c = nxt[0]


def mean(xs):
    return (round(sum(xs) / len(xs), 3), len(xs)) if xs else (None, 0)


def metrics(db) -> dict:
    m = {}
    n_items = db.execute("SELECT count(*) FROM items").fetchone()[0]
    n_con, n_wd = db.execute("SELECT count(*), sum(wikidata_id IS NOT NULL) FROM concepts WHERE canonical_id IS NULL AND id IN (SELECT concept_id FROM item_concepts)").fetchone()
    n_e, n_flag = db.execute("SELECT count(*), coalesce(sum(flagged), 0) FROM concept_prereq_final").fetchone()
    m.update(items=n_items, concepts=n_con, wikidata_share=round(n_wd / max(n_con, 1), 3), prereq_edges=n_e, solid_edges=n_e - n_flag)

    human = {(s, d) for s, d in db.execute("SELECT src_id, dst_id FROM concept_prereqs WHERE source='human'")}
    by_state = {"solid": [], "flagged": [], "absent": []}
    for s, d, v in db.execute("SELECT a_id, b_id, verdict FROM independent_reviews WHERE kind='prereq' AND verdict IS NOT NULL"):
        if (s, d) not in human:  # owner-decided edges are no longer the pipeline's call
            by_state[edge_state(db, s, d)].append(v)
    m["prereq_precision_solid"], m["n_prereq_solid"] = mean(by_state["solid"])
    m["prereq_precision_flagged"], m["n_prereq_flagged"] = mean(by_state["flagged"])
    m["reviewer_ok_on_dropped_edges"], m["n_prereq_dropped"] = mean(by_state["absent"])

    merged, apart = [], []
    for a, b, v in db.execute("SELECT a_id, b_id, verdict FROM independent_reviews WHERE kind='merge' AND verdict IS NOT NULL"):
        (merged if resolve(db, a) == resolve(db, b) else apart).append(v)
    m["merge_precision"], m["n_merged"] = mean(merged)
    m["missed_merge_rate"], m["n_apart"] = mean(apart)  # reviewer says "same" for pairs the pipeline keeps apart

    roles = []
    for i, c, v in db.execute("SELECT a_id, b_id, verdict FROM independent_reviews WHERE kind='item_role' AND verdict IS NOT NULL"):
        if db.execute("SELECT 1 FROM item_concepts WHERE item_id=? AND concept_id=?", (i, resolve(db, c))).fetchone():
            roles.append(v)
    m["role_accuracy"], m["n_roles"] = mean(roles)

    owner = [int(c > 0) for (c,) in db.execute("SELECT confidence FROM concept_prereqs WHERE source='human'")]
    m["owner_prereq_precision"], m["n_owner_prereq"] = mean(owner)  # share of owner-judged (sampled, flagged) edges that were right

    agree = []
    for axis, a, b, w in db.execute("SELECT axis, a_id, b_id, winner_id FROM item_pair_judgements WHERE winner_id IS NOT NULL"):
        ra, rb = (db.execute(f"SELECT rank_{axis} FROM items WHERE id=?", (x,)).fetchone()[0] for x in (a, b))
        agree.append(int((ra > rb) == (w == a)))
    m["owner_pair_agreement"], m["n_owner_pairs"] = mean(agree)

    # owner merge decisions (app review queue): does the live pipeline agree (same <=> resolved to one concept)?
    merges = [int((resolve(db, a) == resolve(db, b)) == bool(same)) for a, b, same in db.execute("SELECT a_id, b_id, same FROM gold_merges")]
    m["owner_merge_agreement"], m["n_owner_merges"] = mean(merges)
    # owner score overrides ("this score is wrong"): mean |pipeline - owner| on the 1-5 scale, lower is better
    diffs = []
    for axis in ("diff_linguistic", "diff_conceptual", "teachability", "research_orientation"):
        diffs += [abs(p - o) for p, o in db.execute(f"""SELECT i.{axis}, u.override_{axis} FROM user_item_state u JOIN items i ON i.id=u.item_id
                                                        WHERE u.override_{axis} IS NOT NULL""")]
    m["owner_override_mae"], m["n_owner_overrides"] = mean(diffs)
    m["n_owner_status"] = db.execute("SELECT count(*) FROM user_item_state WHERE status != 'unread'").fetchone()[0]
    return m


def compare(cur: dict, base: dict) -> list[str]:
    bad = []
    for k in HIGHER_IS_BETTER:
        c, b = cur.get(k), base.get(k)
        if c is None or b is None:
            continue
        tol = TOL if isinstance(b, float) and b <= 1 else max(1, round(TOL * b))
        if c < b - tol:
            bad.append(f"{k}: {c} < baseline {b} (tolerance {tol})")
    for k in LOWER_IS_BETTER:
        c, b = cur.get(k), base.get(k)
        if c is not None and b is not None and c > b + TOL:
            bad.append(f"{k}: {c} > baseline {b} (tolerance {TOL})")
    return bad


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--update-baseline", action="store_true")
    ap.add_argument("--note", default="")
    a = ap.parse_args()
    m = metrics(connect())
    for k, v in m.items():
        print(f"{k:32} {v}")
    with open(VAR / "eval-history.jsonl", "a") as f:
        f.write(json.dumps({"time": time.strftime("%Y-%m-%d %H:%M"), "note": a.note, **m}) + "\n")
    if a.update_baseline:
        BASELINE.parent.mkdir(exist_ok=True)
        BASELINE.write_text(json.dumps(m, indent=1) + "\n")
        print(f"baseline updated: {BASELINE}")
    elif a.check:
        if not BASELINE.exists():
            sys.exit("no eval/baseline.json; run with --update-baseline first")
        bad = compare(m, json.loads(BASELINE.read_text()))
        print("REGRESSION:\n  " + "\n  ".join(bad) if bad else "eval check: OK (no metric worse than baseline)")
        sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
