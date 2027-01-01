"""Independent review: a different model (Opus) re-judges a stratified sample of pipeline decisions.

    .venv/bin/python -m pipeline.review [--n 40] [--model opus]

Not gold. Its job is to (1) estimate precision per stratum without the owner, catching errors that are
correlated across the Sonnet steps, and (2) fill the owner's review queue with the disagreements.
Samples are seeded, and existing reviews are kept, so re-runs only add new items.
"""
import argparse
import random

from rich.console import Console

from . import extract
from .db import connect

console = Console()
SEED = 2026

SCHEMA = {
    "type": "object",
    "properties": {"verdicts": {"type": "array", "items": {
        "type": "object",
        "properties": {"n": {"type": "integer"}, "ok": {"type": "boolean"}, "note": {"type": "string", "description": "<= 15 words"}},
        "required": ["n", "ok", "note"], "additionalProperties": False}}},
    "required": ["verdicts"], "additionalProperties": False,
}
SYSTEM = {
    "prereq": """You audit a learning-order graph for a robotics/ML student. For each numbered claim "A is a prerequisite
of B", answer ok=true only if a learner genuinely needs to understand A BEFORE they can understand B (standard
textbook order). ok=false if A and B are merely related, siblings, the same thing, A is an application/extension of B,
the direction is reversed, or A is so remote it is not a meaningful direct step. Be strict and independent.""",
    "merge": """You audit a concept vocabulary. For each numbered pair, answer ok=true if the two names denote the SAME
concept (synonyms, acronym/expansion, spelling or phrasing variants). ok=false if they are distinct: method vs
variant, general vs specific, concept vs part/aspect of it, or merely related. Be strict and independent.""",
    "item_role": """You audit how a paper relates to a concept. Roles: "introduces" = the paper explains the concept well
enough that a reader could learn it there; "uses" = central to the paper but not taught; "assumes" = the reader must
already know it. For each numbered claim, answer ok=true if the claimed role is right for this paper, judging from its
title, summary and the evidence quote; ok=false otherwise (say which role is right in the note).""",
}


def sample(db, n: int) -> list[tuple]:
    rng = random.Random(SEED)
    out = []
    solid = db.execute("SELECT src_id, dst_id FROM concept_prereq_final WHERE flagged=0 AND sources NOT LIKE '%human%' ORDER BY src_id, dst_id").fetchall()
    flagged = db.execute("SELECT src_id, dst_id FROM concept_prereq_final WHERE flagged=1 ORDER BY src_id, dst_id").fetchall()
    out += [("prereq", a, b, "prereq-solid", 1) for a, b in rng.sample(solid, min(n, len(solid)))]
    out += [("prereq", a, b, "prereq-flagged", 1) for a, b in rng.sample(flagged, min(n, len(flagged)))]
    merged = db.execute("SELECT id, canonical_id FROM concepts WHERE canonical_id IS NOT NULL ORDER BY id").fetchall()
    out += [("merge", a, b, "merge-same", 1) for a, b in rng.sample(merged, min(n, len(merged)))]
    # hard negatives: pairs the judge kept apart, most similar names first (candidates were all >= 0.80 or alias hits)
    distinct = db.execute("SELECT a_id, b_id FROM concept_judgements WHERE same=0 ORDER BY a_id, b_id").fetchall()
    out += [("merge", a, b, "merge-distinct", 0) for a, b in rng.sample(distinct, min(n // 2, len(distinct)))]
    roles = db.execute("""SELECT ic.item_id, ic.concept_id, ic.role FROM item_concepts ic ORDER BY ic.item_id, ic.concept_id, ic.role""").fetchall()
    for role in ("introduces", "assumes", "uses"):
        rr = [r for r in roles if r[2] == role]
        out += [("item_role", i, c, f"role-{role}", 1) for i, c, _ in rng.sample(rr, min(n // 2, len(rr)))]
    return out


def describe(db, kind, a, b) -> str:
    name = lambda c: db.execute("SELECT name, definition FROM concepts WHERE id=?", (c,)).fetchone()
    if kind == "prereq":
        (na, da), (nb, db_) = name(a), name(b)
        return f'"{na}" ({da}) is a prerequisite of "{nb}" ({db_})'
    if kind == "merge":
        (na, da), (nb, db_) = name(a), name(b)
        return f'"{na}" ({da})  vs  "{nb}" ({db_})'
    t, s = db.execute("SELECT title, llm_summary FROM items WHERE id=?", (a,)).fetchone()
    role, ev = db.execute("SELECT role, evidence FROM item_concepts WHERE item_id=? AND concept_id=?", (a, b)).fetchone()
    nb, _ = name(b)
    return f'Paper "{t}" — {s}\n   claim: it {role.upper()} "{nb}". Evidence: "{ev}"'


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=40, help="sample size per stratum (halved for some)")
    ap.add_argument("--model", default="opus")
    ap.add_argument("--batch", type=int, default=20)
    a = ap.parse_args()
    db = connect()
    todo = [s for s in sample(db, a.n) if not db.execute(
        "SELECT 1 FROM independent_reviews WHERE kind=? AND a_id=? AND b_id=? AND model=?", (s[0], s[1], s[2], a.model)).fetchone()]
    console.log(f"{len(todo)} decisions to review with {a.model}")
    for kind in ("prereq", "merge", "item_role"):
        group = [s for s in todo if s[0] == kind]
        for k in range(0, len(group), a.batch):
            chunk = group[k:k + a.batch]
            prompt = "\n".join(f"{n}. {describe(db, *s[:3])}" for n, s in enumerate(chunk))
            out, stats = extract.claude_json(prompt, SCHEMA, SYSTEM[kind], model=a.model)
            got = {v["n"]: v for v in out["verdicts"]}
            for n, (kd, x, y, stratum, pipe) in enumerate(chunk):
                v = got.get(n)
                if v is None:
                    continue
                verdict = int(v["ok"])  # 1 = the edge holds / the pair is the same concept / the role is right
                db.execute("INSERT OR REPLACE INTO independent_reviews (kind, a_id, b_id, stratum, pipeline, verdict, note, model) VALUES (?,?,?,?,?,?,?,?)",
                           (kd, x, y, stratum, pipe, verdict, v["note"], a.model))
            db.commit()
            console.log(f"  {kind} {k + len(chunk)}/{len(group)} (${stats['cost_usd']:.3f})")


if __name__ == "__main__":
    main()
