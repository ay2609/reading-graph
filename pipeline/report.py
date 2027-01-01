"""Static check for the owner: scores, read paths, concept chains, flagged edges -> markdown.

    .venv/bin/python -m pipeline.report [out.md]
Default output: var/report.md.
"""
import sys
from pathlib import Path

import networkx as nx

from .db import connect
from .graph import concept_graph, item_graph

OUT = Path(__file__).resolve().parents[1] / "var" / "report.md"
TARGET_ITEMS = ["black-2024-pi0", "chi-2023-diffusion-policy", "campos-2021-orb-slam3", "kaufmann-2023-champion-drone-racing", "teed-2021-droid-slam", "schulman-2017-ppo"]
TARGET_CONCEPTS = ["proximal policy optimization", "diffusion policy", "factor graph", "graph-based slam", "vision-language-action model", "extended kalman filter"]
TOP1, TOP2 = 6, 2  # read paths show the 6 strongest direct prerequisites and the 2 strongest of each


def spearman(a, b) -> float:
    import numpy as np
    from scipy.stats import rankdata
    ra, rb = rankdata(a), rankdata(b)
    return float(np.corrcoef(ra, rb)[0, 1])


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else OUT
    db = connect()
    slug = {r[0]: r[1] for r in db.execute("SELECT id, slug FROM items")}
    by_slug = {v: k for k, v in slug.items()}
    title = {r[0]: r[1] for r in db.execute("SELECT id, title FROM items")}
    name = {r[0]: r[1] for r in db.execute("SELECT id, name FROM concepts")}
    L = ["# Knowledge graph PoC — Phase 2 static check", ""]

    n_items = len(slug)
    n_raw, n_canon, n_wd = db.execute("SELECT count(*), sum(canonical_id IS NULL), sum(canonical_id IS NULL AND wikidata_id IS NOT NULL) FROM concepts").fetchone()
    n_edges, n_flag = db.execute("SELECT count(*), coalesce(sum(flagged),0) FROM concept_prereq_final").fetchone()
    cost = db.execute("SELECT round(sum(cost_usd),2) FROM extractions").fetchone()[0]
    notes = Path(__file__).resolve().parent.parent / "docs" / "phase2-notes.md"
    if notes.exists():
        L += [notes.read_text()]
    L += [f"{n_items} papers · {n_canon} concepts after merging {n_raw - n_canon} duplicates · {n_wd} linked to Wikidata "
          f"({100 * n_wd // max(n_canon, 1)} %) · {n_edges} prerequisite edges ({n_flag} flagged as low confidence) · LLM spend so far ${cost}", ""]

    L += ["## Scores", "Absolute 1–5 from each paper's own extraction, then the within-library rank (0–100, averaged over 3 shuffled listwise LLM rankings). "
          "Sorted by conceptual rank. conc = prerequisite load, teach = good to learn from, lang = language/notation density, res = research-oriented.", "",
          "| paper | year | genre | conc | conc rank | teach | teach rank | lang | lang rank | res |", "|---|---|---|---|---|---|---|---|---|---|"]
    for r in db.execute("""SELECT title, year, genre, diff_conceptual, rank_conceptual, teachability, rank_teachability, diff_linguistic, rank_linguistic,
                           research_orientation FROM items ORDER BY rank_conceptual"""):
        L.append(f"| {r[0][:60]} | {r[1]} | {r[2]} | {r[3]} | {round(100 * (r[4] or 0))} | {r[5]} | {round(100 * (r[6] or 0))} | {r[7]} | {round(100 * (r[8] or 0))} | {r[9]} |")
    L.append("")
    rho = []
    for a, b in (("diff_conceptual", "rank_conceptual"), ("teachability", "rank_teachability"), ("diff_linguistic", "rank_linguistic")):
        xs = db.execute(f"SELECT {a}, {b} FROM items WHERE {b} IS NOT NULL").fetchall()
        if len(xs) > 2:
            rho.append(f"{a} {spearman([x[0] for x in xs], [x[1] for x in xs]):.2f}")
    L += ["Spearman ρ, absolute score vs rank: " + ", ".join(rho), ""]
    dist = {k: dict(db.execute(f"SELECT {k}, count(*) FROM items GROUP BY {k}").fetchall()) for k in ("diff_conceptual", "teachability")}
    L += ["Spread: " + "; ".join(f"{k} " + " ".join(f"{s}:{n}" for s, n in sorted(v.items())) for k, v in dist.items()), ""]

    G = item_graph(db)
    L += ["## Read paths (papers to read before a target)", "Built only from concept roles: an arrow A → B means A *introduces* concepts that B *assumes* (or *uses* without teaching, half weight). Order = a valid reading order. Shows the 6 strongest direct prerequisites and the 2 strongest of each.", ""]
    for t in TARGET_ITEMS:
        if t not in by_slug or by_slug[t] not in G:
            continue
        tid = by_slug[t]
        # strongest TOP1 direct prerequisites, each with its TOP2 strongest: the full closure of a recent paper is most of the library
        def top(n, k):
            return sorted(G.predecessors(n), key=lambda p: -G[p][n]["weight"])[:k]
        anc = set(top(tid, TOP1))
        anc |= {q for p in list(anc) for q in top(p, TOP2)}
        order = [n for n in nx.topological_sort(G.subgraph(anc | {tid}))]
        L.append(f"**{title[tid]}**")
        for n in order:
            via = [name[c] for (c,) in db.execute("""SELECT DISTINCT a.concept_id FROM item_concepts a JOIN item_concepts b ON a.concept_id=b.concept_id
                     WHERE a.item_id=? AND a.role='introduces' AND b.role IN ('assumes','uses') AND b.item_id IN ({})""".format(",".join(map(str, G.successors(n))) or "0"), (n,))][:4]
            L.append(f"1. {title[n][:80]}" + (f" — gives: {', '.join(via)}" if n != tid and via else ""))
        L.append("")

    C = concept_graph(db)
    cid = {v: k for k, v in name.items()}
    L += ["## Concept chains", "Direct prerequisites, then theirs (two levels). ✓ = confirmed by two or more sources, ? = flagged.", ""]
    for t in TARGET_CONCEPTS:
        c = cid.get(t)
        if c is None or c not in C:
            continue
        L.append(f"**{t}**")
        for p in C.predecessors(c):
            e = C[p][c]
            pp = [f"{name[q]}{'?' if C[q][p]['flagged'] else ''}" for q in C.predecessors(p)][:5]
            L.append(f"- {name[p]} {'?' if e['flagged'] else '✓'} ({e['sources']})" + (f" ← {', '.join(pp)}" if pp else ""))
        L.append("")

    L += ["## Spot-check sample: 15 flagged edges", ""]
    for i, (s, d, c, src) in enumerate(db.execute("SELECT src_id, dst_id, confidence, sources FROM concept_prereq_final WHERE (flagged=1 OR sources LIKE '%human%') ORDER BY (src_id * 7919 + dst_id * 104729) % 1000003 LIMIT 15"), 1):
        L.append(f"{i}. {name[s]} → {name[d]} ({c:.2f}, {src})")
    L += ["", "## Review queue: where the independent reviewer (Opus) disagrees with the pipeline", "",
          "Reply right/wrong by number; answers become gold (concept_prereqs source human / gold_merges).", ""]
    from .eval import edge_state, resolve
    q = []
    for kind, a, b, v, note in db.execute("SELECT kind, a_id, b_id, verdict, note FROM independent_reviews WHERE kind IN ('prereq','merge') ORDER BY kind, a_id, b_id"):
        if kind == "prereq":
            live = edge_state(db, a, b) != "absent"
            if live != bool(v) and not db.execute("SELECT 1 FROM concept_prereqs WHERE source='human' AND src_id=? AND dst_id=?", (a, b)).fetchone():
                q.append(f"{name[a]} → {name[b]}: pipeline {'keeps' if live else 'drops'} it; reviewer: {note}")
        else:
            live = resolve(db, a) == resolve(db, b)
            if live != bool(v):
                q.append(f"{name[a]} = {name[b]}? pipeline {'merged' if live else 'kept apart'}; reviewer: {note}")
    L += [f"{i}. {x}" for i, x in enumerate(q, 1)] or ["(empty)"]
    L += ["", "## Merges (sample)", ""]
    for r in db.execute("""SELECT k.name, group_concat(m.name, ' / ') FROM concepts m JOIN concepts k ON k.id=m.canonical_id
                           GROUP BY k.id ORDER BY k.id LIMIT 15"""):
        L.append(f"- {r[0]} ← {r[1]}")
    out.write_text("\n".join(L) + "\n")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
