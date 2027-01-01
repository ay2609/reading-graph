// Deterministic graph layout on plain arrays, so it can run in a web worker (layout.worker.ts) or inline.
// Seeds nodes around cluster centres (cluster = OpenAlex subfield), runs ForceAtlas2 for a fixed iteration
// count, then pulls every node toward its cluster centroid so clusters read as groups.
import Graph from 'graphology';
import forceAtlas2 from 'graphology-layout-forceatlas2';

export interface LayoutInput {
  mode: 'items' | 'concepts';
  rank: number[];            // difficulty 0..1 (easy -> left)
  cluster: number[];         // cluster index per node, -1 = none
  nClusters: number;
  edges: [number, number][]; // node indices
}

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Returns [x0, y0, x1, y1, ...]. */
export function computeLayout(inp: LayoutInput): Float64Array {
  const n = inp.rank.length;
  const concepts = inp.mode === 'concepts';
  const g = new Graph({ type: 'directed', multi: false });
  const r = rng(n * 7919 + inp.edges.length);
  const K = Math.max(1, inp.nClusters);
  const ring = concepts ? 10 : 7;
  const centre = (c: number) => (c < 0 || K === 1 ? [0, 0] : [Math.cos((2 * Math.PI * c) / K + 0.4) * ring, Math.sin((2 * Math.PI * c) / K + 0.4) * ring]);
  for (let i = 0; i < n; i++) {
    const [cx, cy] = centre(inp.cluster[i]);
    g.addNode(String(i), { x: cx + (inp.rank[i] - 0.5) * 6 + (r() - 0.5) * 4, y: cy + (r() - 0.5) * 6 });
  }
  for (const [s, d] of inp.edges) if (s !== d && !g.hasDirectedEdge(String(s), String(d))) g.addDirectedEdge(String(s), String(d));
  if (n > 1) {
    forceAtlas2.assign(g, {
      iterations: concepts ? 300 : 400,
      settings: { gravity: n > 100 ? 0.5 : 1.2, scalingRatio: n > 100 ? 3 : 8, slowDown: 2, barnesHutOptimize: n > 200, strongGravityMode: true },
    });
  }
  const out = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) { out[2 * i] = g.getNodeAttribute(String(i), 'x'); out[2 * i + 1] = g.getNodeAttribute(String(i), 'y'); }

  // pull toward cluster centroids; concepts also push the centroids apart
  const sum = Array.from({ length: K }, () => [0, 0, 0]);
  for (let i = 0; i < n; i++) { const c = inp.cluster[i]; if (c >= 0) { sum[c][0] += out[2 * i]; sum[c][1] += out[2 * i + 1]; sum[c][2]++; } }
  const pull = concepts ? 0.5 : 0.8, expand = concepts ? 1.5 : 1.0;
  for (let i = 0; i < n; i++) {
    const c = inp.cluster[i];
    if (c < 0 || !sum[c][2]) continue;
    const mx = sum[c][0] / sum[c][2], my = sum[c][1] / sum[c][2];
    out[2 * i] = mx * expand + (out[2 * i] - mx) * pull;
    out[2 * i + 1] = my * expand + (out[2 * i + 1] - my) * pull;
  }
  if (!concepts) {
    // keep the easy-left / hard-right drift visible after the forces have mixed everything
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < n; i++) { min = Math.min(min, out[2 * i]); max = Math.max(max, out[2 * i]); }
    const span = max - min || 1;
    for (let i = 0; i < n; i++) out[2 * i] = out[2 * i] * 0.8 + (inp.rank[i] - 0.5) * span * 0.35;
  }
  return out;
}
