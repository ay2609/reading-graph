"""Within-library ranking per axis (one listwise LLM call each), stored as percentiles next to the absolute scores.

    .venv/bin/python -m pipeline.rank

Why: absolute 1-5 scores from per-item extraction bunch at 3 (28/40 items teachability 3), so graph colours barely
vary. Comparing items side by side is more reliable than absolute scoring (pairwise/listwise > pointwise).
The UI colours by rank_*; the absolute scores and the owner's overrides stay the reference for validation.
"""
import random

from rich.console import Console

from . import extract
from .db import connect

console = Console()
RUNS = 3
AXES = {
    "rank_conceptual": ("diff_conceptual", "prerequisite load: how much specialised background the reader must already have (most first = HARDEST)"),
    "rank_teachability": ("teachability", "how good the item is to LEARN FROM for a newcomer: builds intuition, explains step by step, worked examples (most first = MOST TEACHABLE)"),
    "rank_linguistic": ("diff_linguistic", "density of prose and notation: equations, proofs, terseness (most first = DENSEST)"),
}
SCHEMA = {"type": "object", "properties": {"order": {"type": "array", "items": {"type": "integer"}}}, "required": ["order"], "additionalProperties": False}
SYSTEM = """Rank technical readings along one axis. Assume introductory mathematics and programming. Return every item number exactly once, ordered as asked.
Judge from the summaries, the assumed concepts and the annotator's notes; ignore fame and recency."""


def main() -> None:
    db = connect()
    items = db.execute("SELECT * FROM items").fetchall()
    assumes = {r["id"]: [n for (n,) in db.execute(
        "SELECT c.name FROM item_concepts ic JOIN concepts c ON c.id=ic.concept_id WHERE ic.item_id=? AND ic.role='assumes' ORDER BY salience DESC LIMIT 8", (r["id"],))]
        for r in items}
    for col, (score_col, axis) in AXES.items():
        pct = {r["id"]: [] for r in items}
        for run in range(RUNS):
            order = items[:]
            random.Random(f"{col}-{run}").shuffle(order)  # different input order per run; averages out position bias
            lines = [f"{n}. {r['title']} ({r['year']}, {r['genre']}). {r['llm_summary']} Assumes: {', '.join(assumes[r['id']])}. "
                     f"Note: {r[score_col + '_why']}" for n, r in enumerate(order)]
            out, stats = extract.claude_json(f"AXIS: {axis}\n\n" + "\n".join(lines), SCHEMA, SYSTEM)
            seen = [i for i in dict.fromkeys(out["order"]) if 0 <= i < len(order)]
            seen += [i for i in range(len(order)) if i not in seen]
            n = len(seen)
            for pos, i in enumerate(seen):
                pct[order[i]["id"]].append(1 - pos / max(n - 1, 1))
            console.log(f"{col} run {run}: ranked {len(out['order'])}/{n} (${stats['cost_usd']:.3f})")
        for item_id, v in pct.items():
            db.execute(f"UPDATE items SET {col}=? WHERE id=?", (round(sum(v) / len(v), 3), item_id))
        db.commit()


if __name__ == "__main__":
    main()
