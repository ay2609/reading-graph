import Graph from 'graphology';
import type { ConceptGraph, ItemGraph, Status } from '../api';
import { rampColor, type Theme } from './ramp';
import { runLayout } from './layout-client';

export type Mode = 'items' | 'concepts';
export const DIMMED: Status[] = ['read', 'understood'];
export type Ring = 'known' | 'partial' | null;

/** Ring colours (accent = known, muted = partial) and thickness as a fraction of the node radius. */
export const RING_COLOR: Record<Theme, { known: string; partial: string }> = {
  dark: { known: '#e3b95b', partial: '#a7afbb' },
  light: { known: '#8a5a00', partial: '#5f6672' },
};
export const RING_SIZE = { known: 0.34, partial: 0.16 };

export function applyRing(g: Graph, theme: Theme) {
  g.forEachNode((n, a) => {
    const ring = a.ring as Ring;
    g.mergeNodeAttributes(n, ring
      ? { ringColor: RING_COLOR[theme][ring], ringSize: RING_SIZE[ring] }
      : { ringColor: a.color, ringSize: 0 });
  });
}

export function shortTitle(t: string, max = 30) {
  const s = t.split(/[:—–]/)[0].trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

/** Short labels, made unique: two papers that share a truncated title get their subtitle / year. */
export function itemLabels(nodes: { id: number; title: string; year: number | null }[]): Map<number, string> {
  const base = new Map(nodes.map((n) => [n.id, shortTitle(n.title)]));
  const count = new Map<string, number>();
  for (const l of base.values()) count.set(l, (count.get(l) ?? 0) + 1);
  const out = new Map<number, string>();
  for (const n of nodes) {
    let l = base.get(n.id)!;
    if (count.get(l)! > 1) {
      const parts = n.title.split(/:\s+/);
      const cut = (t: string, m: number) => (t.length > m ? t.slice(0, m - 1).trimEnd() + '…' : t);
      l = parts.length > 1 ? `${cut(parts[0], 26)}: ${cut(parts.slice(1).join(': '), 18)}` : cut(n.title, 46);
    }
    out.set(n.id, l);
  }
  const seen = new Map<string, number>();
  for (const l of out.values()) seen.set(l, (seen.get(l) ?? 0) + 1);
  for (const n of nodes) if (seen.get(out.get(n.id)!)! > 1) out.set(n.id, `${out.get(n.id)} (${n.year ?? '#' + n.id})`);
  return out;
}

export const itemLabel = (label: string, status: string) => (status === 'understood' ? '✓ ' : '') + label;
export const conceptLabel = (name: string, level: string | null) => (level === 'known' ? '✓ ' : level === 'partial' ? '◐ ' : '') + name;

/** Cluster index per node: biggest cluster first, ties alphabetical; null subfield = -1. */
export function clusterIndex(subfields: (string | null)[]): { names: string[]; index: number[] } {
  const count = new Map<string, number>();
  for (const s of subfields) if (s) count.set(s, (count.get(s) ?? 0) + 1);
  const names = [...count.keys()].sort((a, b) => count.get(b)! - count.get(a)! || a.localeCompare(b));
  const at = new Map(names.map((n, i) => [n, i]));
  return { names, index: subfields.map((s) => (s ? at.get(s)! : -1)) };
}

export async function buildItemGraph(data: ItemGraph, theme: Theme, aspect = 1): Promise<Graph> {
  const g = new Graph({ type: 'directed', multi: false });
  const labels = itemLabels(data.nodes);
  const cl = clusterIndex(data.nodes.map((n) => n.cluster));
  data.nodes.forEach((n, i) => {
    const ring: Ring = n.status === 'understood' ? 'known' : null;
    g.addNode(String(n.id), {
      type: 'ring', label: itemLabel(labels.get(n.id)!, n.status), baseLabel: labels.get(n.id), fullTitle: n.title,
      color: rampColor(n.rank_conceptual, theme), size: 5 + 11 * n.rank_teachability,
      rankConceptual: n.rank_conceptual, rankTeachability: n.rank_teachability,
      status: n.status, dimmed: DIMMED.includes(n.status), ring, subfield: n.subfield, cluster: n.cluster, genre: n.genre,
      clusterIdx: cl.index[i], hidden: false, x: 0, y: 0,
    });
  });
  const edges: [number, number][] = [];
  const ids = new Map(data.nodes.map((n, i) => [String(n.id), i]));
  for (const e of data.edges) {
    if (e.kind !== 'prereq') continue; // similar edges live in the item detail, not the graph
    const s = String(e.src), d = String(e.dst);
    if (!g.hasNode(s) || !g.hasNode(d) || g.hasDirectedEdge(s, d)) continue;
    g.addDirectedEdge(s, d, { kind: e.kind, weight: e.weight, dashed: e.weight < 0.5, type: e.weight < 0.5 ? 'dashed' : 'arrow', size: 1.6 });
    edges.push([ids.get(s)!, ids.get(d)!]);
  }
  await place(g, 'items', data.nodes.map((n) => n.rank_conceptual), cl.index, cl.names.length, edges, aspect);
  g.setAttribute('clusters', cl.names);
  applyRing(g, theme);
  return g;
}

export async function buildConceptGraph(data: ConceptGraph, theme: Theme, aspect = 1): Promise<Graph> {
  const g = new Graph({ type: 'directed', multi: false });
  const maxN = Math.max(1, ...data.nodes.map((n) => n.n_items));
  const cl = clusterIndex(data.nodes.map((n) => n.cluster));
  data.nodes.forEach((n, i) => {
    g.addNode(String(n.id), {
      type: 'ring', label: conceptLabel(n.name, n.level), baseLabel: n.name, fullTitle: n.name, aliases: n.aliases ?? [],
      color: rampColor(n.difficulty, theme), size: 3 + 9 * Math.sqrt(n.n_items / maxN),
      rankConceptual: n.difficulty, nItems: n.n_items, level: n.level, ring: n.level as Ring, status: n.level ?? 'unknown',
      dimmed: false, subfield: n.subfield, cluster: n.cluster, clusterIdx: cl.index[i], hidden: false, x: 0, y: 0,
    });
  });
  const ids = new Map(data.nodes.map((n, i) => [String(n.id), i]));
  const edges: [number, number][] = [];
  for (const e of data.edges) {
    const s = String(e.src), d = String(e.dst);
    if (!g.hasNode(s) || !g.hasNode(d) || g.hasDirectedEdge(s, d)) continue;
    g.addDirectedEdge(s, d, { kind: 'prereq', weight: e.confidence, dashed: e.flagged, type: e.flagged ? 'dashed' : 'arrow', size: 1 });
    edges.push([ids.get(s)!, ids.get(d)!]);
  }
  await place(g, 'concepts', data.nodes.map((n) => n.difficulty), cl.index, cl.names.length, edges, aspect);
  g.setAttribute('clusters', cl.names);
  applyRing(g, theme);
  return g;
}

/** Stretch the layout so its bounding box has the stage's aspect ratio (a portrait phone stage would otherwise waste half its height). */
function fitAspect(pos: Float64Array, aspect: number) {
  const n = pos.length / 2;
  if (n < 2 || !(aspect > 0)) return;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) { x0 = Math.min(x0, pos[2 * i]); x1 = Math.max(x1, pos[2 * i]); y0 = Math.min(y0, pos[2 * i + 1]); y1 = Math.max(y1, pos[2 * i + 1]); }
  const cur = (x1 - x0 || 1) / (y1 - y0 || 1);
  const f = Math.min(2.4, Math.max(1 / 2.4, aspect / cur));
  for (let i = 0; i < n; i++) { if (f > 1) pos[2 * i] *= f; else pos[2 * i + 1] /= f; }
}

async function place(g: Graph, mode: Mode, rank: number[], cluster: number[], nClusters: number, edges: [number, number][], aspect: number) {
  const pos = await runLayout({ mode, rank: rank.map((r) => r ?? 0.5), cluster, nClusters, edges });
  fitAspect(pos, aspect);
  let i = 0;
  g.forEachNode((n) => { g.mergeNodeAttributes(n, { x: pos[2 * i], y: pos[2 * i + 1] }); i++; });
}

const SHORT: Record<string, string> = {
  'Artificial Intelligence': 'AI',
  'Computer Vision and Pattern Recognition': 'Computer vision',
  'Control and Systems Engineering': 'Control systems',
  'Computational Theory and Mathematics': 'Theory & maths',
  'Management Science and Operations Research': 'Operations research',
};
/** A cluster label short enough for a phone: known OpenAlex subfields get a short name, others are cut at a word. */
export function shortCluster(name: string): string {
  if (SHORT[name]) return SHORT[name];
  if (name.length <= 24) return name;
  const cut = name.slice(0, 23).replace(/\s+\S*$/, '');
  return (cut || name.slice(0, 23)) + '…';
}

export function recolor(g: Graph, theme: Theme) {
  g.forEachNode((n, a) => g.setNodeAttribute(n, 'color', rampColor(a.rankConceptual, theme)));
  applyRing(g, theme);
}

const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

export interface ClusterStat { idx: number; name: string; n: number; mx: number; my: number; x0: number; x1: number; y0: number; y1: number }
/** Per cluster, over the nodes that are not hidden: the median centre and the 10th-90th percentile "core" box (graph coordinates). */
export function clusterStats(g: Graph): ClusterStat[] {
  const names: string[] = g.getAttribute('clusters') ?? [];
  const xs: number[][] = names.map(() => []), ys: number[][] = names.map(() => []);
  g.forEachNode((_n, a) => { if (!a.hidden && a.clusterIdx >= 0) { xs[a.clusterIdx].push(a.x); ys[a.clusterIdx].push(a.y); } });
  const out: ClusterStat[] = [];
  names.forEach((name, idx) => {
    if (!xs[idx].length) return;
    const x = [...xs[idx]].sort((a, b) => a - b), y = [...ys[idx]].sort((a, b) => a - b);
    out.push({ idx, name, n: x.length, mx: pct(x, 0.5), my: pct(y, 0.5), x0: pct(x, 0.1), x1: pct(x, 0.9), y0: pct(y, 0.1), y1: pct(y, 0.9) });
  });
  return out;
}
