//! Item prereq graph (port of pipeline/graph.py:item_graph) and the small graph helpers the routes need.
use crate::error::Result;
use rusqlite::Connection;
use std::collections::{BTreeMap, BTreeSet};

pub const MIN_ITEM_W: f64 = 0.25;
/// Item prereq edges lighter than this are drawn dashed.
pub const FLAG_BELOW: f64 = 0.5;

pub type Edges = BTreeMap<(i64, i64), f64>;

/// Keep the stronger direction of mutual edges (exact tie: the edge whose src has the lower id),
/// then, while a cycle exists, remove its lightest edge (ties: lowest (src, dst)).
pub fn item_graph(conn: &Connection) -> Result<Edges> {
    let mut edges = Edges::new();
    let mut st = conn.prepare("SELECT src_id, dst_id, weight FROM item_edges WHERE type='prereq' AND weight>=?1 ORDER BY src_id, dst_id")?;
    for row in st.query_map([MIN_ITEM_W], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, f64>(2)?)))? {
        let (s, d, w) = row?;
        edges.insert((s, d), w);
    }
    let snapshot: Vec<(i64, i64)> = edges.keys().copied().collect();
    for (s, d) in snapshot {
        if let (Some(&w1), Some(&w2)) = (edges.get(&(s, d)), edges.get(&(d, s))) {
            let weaker = if w1 < w2 { (s, d) } else { (d, s) };
            edges.remove(&weaker);
        }
    }
    while let Some(cycle) = find_cycle(edges.keys().copied()) {
        let lightest = cycle
            .into_iter()
            .min_by(|a, b| edges[a].partial_cmp(&edges[b]).unwrap().then(a.cmp(b)))
            .expect("a cycle has edges");
        edges.remove(&lightest);
    }
    Ok(edges)
}

/// Some directed cycle (as its list of edges) or None. Deterministic: DFS from the lowest node, lowest neighbour first.
pub fn find_cycle(edges: impl IntoIterator<Item = (i64, i64)>) -> Option<Vec<(i64, i64)>> {
    let mut adj: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for (s, d) in edges {
        adj.entry(s).or_default().push(d);
    }
    for v in adj.values_mut() {
        v.sort();
    }
    let mut done: BTreeSet<i64> = BTreeSet::new();
    for &start in adj.keys() {
        if done.contains(&start) {
            continue;
        }
        // iterative DFS: stack of (node, index of next neighbour); `path` mirrors the stack
        let mut stack = vec![(start, 0usize)];
        let mut path = vec![start];
        while let Some(top) = stack.last_mut() {
            let (node, i) = *top;
            top.1 += 1;
            let next = adj.get(&node).and_then(|n| n.get(i)).copied();
            match next {
                None => {
                    done.insert(node);
                    stack.pop();
                    path.pop();
                }
                Some(n) if done.contains(&n) => {}
                Some(n) => {
                    if let Some(pos) = path.iter().position(|&p| p == n) {
                        let mut cyc: Vec<(i64, i64)> = path[pos..].windows(2).map(|w| (w[0], w[1])).collect();
                        cyc.push((node, n));
                        return Some(cyc);
                    }
                    stack.push((n, 0));
                    path.push(n);
                }
            }
        }
    }
    None
}

/// Is there a directed path from `from` to `to` in `edges`?
pub fn has_path(edges: &[(i64, i64)], from: i64, to: i64) -> bool {
    let mut adj: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
    for &(s, d) in edges {
        adj.entry(s).or_default().push(d);
    }
    let mut seen = BTreeSet::from([from]);
    let mut todo = vec![from];
    while let Some(n) = todo.pop() {
        if n == to {
            return true;
        }
        for &m in adj.get(&n).into_iter().flatten() {
            if seen.insert(m) {
                todo.push(m);
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_and_misses_cycles() {
        assert!(find_cycle([(1, 2), (2, 3)]).is_none());
        let c = find_cycle([(1, 2), (2, 3), (3, 1), (3, 4)]).unwrap();
        assert_eq!(c.len(), 3);
        assert!(has_path(&[(1, 2), (2, 3)], 1, 3));
        assert!(!has_path(&[(1, 2), (2, 3)], 3, 1));
    }
}
