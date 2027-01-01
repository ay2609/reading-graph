"""Shared graph definitions, so the report, tests and eval (and later the server) agree on what "before" means."""
import networkx as nx

MIN_ITEM_W = 0.25  # weakest "read A before B" item edge kept


def item_graph(db, min_w: float = MIN_ITEM_W) -> nx.DiGraph:
    """Item prereq graph: keep the stronger direction of mutual edges, then break cycles at the weakest edge."""
    G = nx.DiGraph()
    G.add_nodes_from(r[0] for r in db.execute("SELECT id FROM items"))
    for s, d, w in db.execute("SELECT src_id, dst_id, weight FROM item_edges WHERE type='prereq' AND weight>=?", (min_w,)):
        G.add_edge(s, d, weight=w)
    for s, d in list(G.edges):
        if G.has_edge(d, s) and G.has_edge(s, d):
            G.remove_edge(*((s, d) if G[s][d]["weight"] < G[d][s]["weight"] else (d, s)))
    while True:
        try:
            cyc = nx.find_cycle(G)
        except nx.NetworkXNoCycle:
            return G
        G.remove_edge(*min(cyc, key=lambda e: G[e[0]][e[1]]["weight"])[:2])


def concept_graph(db) -> nx.DiGraph:
    C = nx.DiGraph()
    for s, d, c, src, f in db.execute("SELECT src_id, dst_id, confidence, sources, flagged FROM concept_prereq_final"):
        C.add_edge(s, d, confidence=c, sources=src, flagged=f)
    return C


def concept_id(db, name: str) -> int | None:
    """Canonical id for a concept name or alias (follows canonical_id)."""
    row = db.execute("SELECT id FROM concepts WHERE name=?", (name.lower(),)).fetchone()
    if row is None:
        row = db.execute("SELECT c.id FROM concepts c, json_each(c.aliases) a WHERE lower(a.value)=? LIMIT 1", (name.lower(),)).fetchone()
    if row is None:
        return None
    cid = row[0]
    while True:
        nxt = db.execute("SELECT canonical_id FROM concepts WHERE id=?", (cid,)).fetchone()[0]
        if not nxt:
            return cid
        cid = nxt
