import Sigma from 'sigma';
import { createNodeBorderProgram } from '@sigma/node-border';
import type Graph from 'graphology';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { errText, getConceptGraph, getItemGraph, getMeta, type Meta, type Status } from '../api';
import { applyRing, buildConceptGraph, shortCluster, buildItemGraph, clusterStats, conceptLabel, DIMMED, itemLabel, recolor, type Mode, type Ring } from '../lib/graph';
import { DashedArrow, SolidArrow } from '../lib/dashed-arrow';
import { dimColor, mix, rampColor, rampGradient } from '../lib/ramp';
import { fitText, placeLabels, type LabelCand, type Placed } from '../lib/labels';
import { DetailPanel } from './Detail';
import { GraphSearch, type SearchEntry } from './GraphSearch';
import { useMedia } from '../lib/hooks';
import { openPanel, panel, route, setQuery, sheet, statusEvent, theme } from '../store';
import { ErrorBox } from '../lib/ui';

const BG = { dark: '#14161a', light: '#f4f2ec' };
const INK = { dark: '#e6e8ec', light: '#1c1f25' };
const EDGE = { dark: '#7d8696', light: '#6f7684' };
const ACCENT = { dark: '#e3b95b', light: '#8a5a00' };
const FONT = 'Inter Variable, system-ui, sans-serif';

/** One node program: fill + an optional ring (known = thick accent ring, partial = thin muted ring). */
const RingProgram = createNodeBorderProgram({
  borders: [
    { size: { attribute: 'ringSize', defaultValue: 0, mode: 'relative' }, color: { attribute: 'ringColor', defaultValue: '#888888' } },
    { size: { fill: true }, color: { attribute: 'color' } },
  ],
});

declare global { interface Window { __kg?: Record<string, unknown> } }

interface Filters { cluster: string; genre: string; status: string; known: string }
const STATUS_WORD: Record<string, string> = { unread: 'Unread', reading: 'Reading', read: 'Read', understood: 'Understood', too_hard: 'Too hard' };
const TOP_CONCEPTS = 20;
const MIN_TOUCH_RADIUS = 8;
const MAX_RADIUS = { phone: 14, desktop: 18 }; // max on-screen node radius (px)
/** Cluster labels are drawn only when zoomed OUT beyond the default fit (camera ratio 1). */
const LABELS_ABOVE_RATIO = 1.05;

function applyFilters(g: Graph, f: Filters, mode: Mode) {
  g.forEachNode((n, a) => {
    let hide = false;
    if (mode === 'items') hide = !!((f.genre && a.genre !== f.genre) || (f.status && a.status !== f.status));
    else if (f.known) hide = f.known === 'unknown' ? !!a.level : a.level !== f.known;
    g.setNodeAttribute(n, 'hidden', hide);
  });
}

const isPhoneLayout = () => window.matchMedia('(max-width: 899px)').matches;
export const peekPx = () => Math.round(window.innerHeight * 0.45);

export function GraphView({ view }: { view: Mode }) {
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const sigma = useRef<Sigma | null>(null);
  const graph = useRef<Graph | null>(null);
  const sel = useRef<{ node: string | null; hover: string | null; around: Set<string> }>({ node: null, hover: null, around: new Set() });
  const placed = useRef<Map<string, Placed>>(new Map());
  const clusterEls = useRef<Map<string, HTMLElement>>(new Map());
  const clusterRects = useRef<{ x0: number; y0: number; x1: number; y1: number }[]>([]);
  const focus = useRef('');
  const rectSig = useRef('');
  const prevFocus = useRef('');
  const top = useRef<Set<string>>(new Set());
  const zoomedIn = useRef(false);
  const minSize = useRef(0);
  const lastZoomRefresh = useRef(1);
  const pointer = useRef<'touch' | 'mouse'>(window.matchMedia('(pointer: coarse)').matches ? 'touch' : 'mouse');
  const lastTap = useRef({ t: 0, x: -1, y: -1, touch: false });
  const filtersRef = useRef<Filters>({ cluster: '', genre: '', status: '', known: '' });
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<'loading' | 'layout' | 'ready'>('loading');
  const [tick, setTick] = useState(0);
  const [empty, setEmpty] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [counts, setCounts] = useState({ nodes: 0, edges: 0 });
  const [clusters, setClusters] = useState<string[]>([]);
  const themeRef = useRef(theme.value);
  themeRef.current = theme.value;

  const q = route.value.query;
  const filters: Filters = { cluster: q.get('cluster') ?? '', genre: q.get('genre') ?? '', status: q.get('status') ?? '', known: q.get('known') ?? '' };
  filtersRef.current = filters;
  focus.current = filters.cluster;
  const fkey = JSON.stringify(filters);

  useEffect(() => { getMeta().then(setMeta, () => undefined); }, []);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const on = (e: PointerEvent) => {
      pointer.current = e.pointerType === 'mouse' ? 'mouse' : 'touch';
      if (pointer.current === 'touch' && sel.current.hover) { sel.current.hover = null; sigma.current?.refresh({ skipIndexation: true }); }
    };
    el.addEventListener('pointerdown', on, { capture: true });
    return () => el.removeEventListener('pointerdown', on, { capture: true });
  }, []);

  // ---- label priority: who gets a label, and who wins when labels collide
  const prio = (n: string, a: Record<string, any>): number | null => {
    if (a.hidden) return null;
    const s = sel.current;
    if (focus.current && a.cluster !== focus.current && n !== s.node) return null; // dimmed cluster: no labels
    if (n === s.node) return 1000;
    if (n === s.hover) return 900;
    if (s.node) return s.around.has(n) ? 500 + a.size : null;
    if (view === 'items') return 100 + a.size;
    if (a.level) return 300 + (a.nItems ?? 0);
    if (top.current.has(n)) return 200 + (a.nItems ?? 0);
    return zoomedIn.current ? 10 + (a.nItems ?? 0) : null;
  };

  // ---- build + mount the graph whenever the view (items / concepts) changes
  useEffect(() => {
    let dead = false;
    let sg: Sigma | null = null;
    let ro: ResizeObserver | null = null;
    setError(''); setEmpty(false); setPhase('loading'); setCounts({ nodes: 0, edges: 0 });
    if (panel.value && panel.value.kind !== (view === 'items' ? 'item' : 'concept')) openPanel(null);
    if (window.__kg) window.__kg.view = '';
    const th = themeRef.current;
    const measureCanvas = document.createElement('canvas').getContext('2d')!;
    const widths = new Map<string, number>();
    const measure = (t: string) => {
      let w = widths.get(t);
      if (w == null) { measureCanvas.font = `500 12px ${FONT}`; w = measureCanvas.measureText(t).width; widths.set(t, w); }
      return w;
    };
    (async () => {
      const data = await (view === 'items' ? getItemGraph() : getConceptGraph());
      if (dead) return;
      setPhase('layout'); setCounts({ nodes: data.nodes.length, edges: data.edges.length });
      await new Promise((r) => setTimeout(r, 0)); // let "Laying out…" paint
      const aspect = (box.current?.clientWidth || 1) / Math.max(1, box.current?.clientHeight || 1);
      const g = await (view === 'items' ? buildItemGraph(data as any, th, aspect) : buildConceptGraph(data as any, th, aspect));
      if (dead || !box.current) return;
      graph.current = g;
      setCounts({ nodes: g.order, edges: g.size });
      setClusters(g.getAttribute('clusters') ?? []);
      setEmpty(g.order === 0);
      applyFilters(g, filtersRef.current, view);
      sel.current = { node: null, hover: null, around: new Set() };
      placed.current = new Map();
      top.current = new Set(
        g.nodes().filter((n) => g.hasNodeAttribute(n, 'nItems')).sort((a, b) => g.getNodeAttribute(b, 'nItems') - g.getNodeAttribute(a, 'nItems') || Number(a) - Number(b)).slice(0, TOP_CONCEPTS),
      );
      zoomedIn.current = false;
      sg = new Sigma(g, box.current, {
        defaultNodeType: 'ring',
        allowInvalidContainer: true,
        stagePadding: isPhoneLayout() ? 50 : 30,
        nodeProgramClasses: { ring: RingProgram },
        defaultEdgeType: 'arrow',
        edgeProgramClasses: { arrow: SolidArrow, dashed: DashedArrow },
        renderEdgeLabels: false,
        labelFont: FONT,
        labelSize: 12,
        labelWeight: '500',
        labelColor: { color: INK[themeRef.current] },
        labelRenderedSizeThreshold: 100000, // labels are chosen by our own placement (forced), not sigma's grid
        zoomToSizeRatioFunction: (ratio: number) => Math.pow(ratio, 0.25), // on-screen node size grows sub-linearly with zoom
        minCameraRatio: 0.08,
        maxCameraRatio: 6,
        zIndex: true,
        enableEdgeEvents: false,
        defaultDrawNodeLabel: (ctx, d: any, s) => {
          const p = placed.current.get(d.nodeKey);
          if (!p) return;
          const t = themeRef.current;
          ctx.font = `500 ${s.labelSize}px ${s.labelFont}`;
          ctx.lineJoin = 'round'; ctx.lineWidth = 3; ctx.strokeStyle = BG[t]; // thin, crisp halo (no blur)
          ctx.strokeText(p.text, p.x, p.y);
          ctx.fillStyle = INK[t];
          ctx.fillText(p.text, p.x, p.y);
        },
        defaultDrawNodeHover: (ctx, d: any, s) => {
          const label = d.label; if (!label) return;
          if (d.nodeKey !== sel.current.hover) return; // boxed label only while a mouse really hovers (never after a touch)
          if (d.nodeKey === sel.current.node && placed.current.has(d.nodeKey)) return; // the selected node already has its placed label
          const t = themeRef.current;
          ctx.font = `600 ${s.labelSize}px ${s.labelFont}`;
          const W = sg!.getDimensions().width, off = d.size + 5;
          const room = { r: W - 4 - (d.x + off), l: d.x - off - 4 };
          const side = room.r >= room.l ? 'r' : 'l';
          const text = fitText(label, Math.max(40, room[side] - 12), (x) => ctx.measureText(x).width) ?? label;
          const w = ctx.measureText(text).width + 12;
          const x = side === 'r' ? d.x + off : d.x - off - w;
          ctx.fillStyle = BG[t]; ctx.strokeStyle = EDGE[t]; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.roundRect(x, d.y - 11, w, 22, 6); ctx.fill(); ctx.stroke();
          ctx.fillStyle = INK[t]; ctx.fillText(text, x + 6, d.y + 4);
        },
        nodeReducer: (n, a) => {
          const t = themeRef.current, s = sel.current;
          const out: Record<string, any> = { ...a, nodeKey: n };
          const k = sg ? sg.scaleSize(1) : 1, maxPx = window.innerWidth < 900 ? MAX_RADIUS.phone : MAX_RADIUS.desktop;
          out.size = Math.min(Math.max(a.size * k, minSize.current), maxPx) / Math.max(k, 1e-6); // px: touch minimum, hard cap
          out.color = a.dimmed ? dimColor(a.color, BG[t]) : a.color;
          const outFocus = !!focus.current && a.cluster !== focus.current;
          if ((s.node && n !== s.node && !s.around.has(n)) || (outFocus && n !== s.node)) {
            out.color = mix(out.color, BG[t], 0.8);
            out.ringColor = mix(a.ringColor, BG[t], 0.8);
          }
          if (n === s.node) { out.size = out.size * 1.3; out.zIndex = 2; }
          if (n === s.hover) out.zIndex = 2;
          out.forceLabel = prio(n, a) != null;
          return out;
        },
        edgeReducer: (e, a) => {
          const t = themeRef.current, s = sel.current, gg = graph.current!;
          const out: Record<string, any> = { ...a, color: mix(EDGE[t], BG[t], view === 'concepts' ? 0.68 : 0.35) };
          if (focus.current && !s.node) {
            const inC = gg.getNodeAttribute(gg.source(e), 'cluster') === focus.current && gg.getNodeAttribute(gg.target(e), 'cluster') === focus.current;
            if (!inC) out.color = mix(EDGE[t], BG[t], 0.9);
          }
          if (s.node) {
            const touches = gg.source(e) === s.node || gg.target(e) === s.node;
            out.color = touches ? ACCENT[t] : mix(EDGE[t], BG[t], 0.85);
            if (touches) out.size = a.size * 1.5;
          }
          return out;
        },
      });
      sigma.current = sg;
      const kind = view === 'items' ? 'item' : 'concept';
      minSize.current = window.matchMedia('(pointer: coarse)').matches ? MIN_TOUCH_RADIUS : 0; // on-screen px
      sg.refresh();

      // keep sigma's canvases in step with the container (the side panel resizes the stage)
      ro = new ResizeObserver(() => {
        if (dead || !box.current?.clientWidth || !box.current.clientHeight) return; // hidden or detached container
        try { sg?.resize(); sg?.refresh({ skipIndexation: true }); } catch { /* container went away */ }
      });
      ro.observe(box.current);

      // ---- taps: the nearest node within 20 px on touch (6 px beyond the node edge for a mouse)
      const tap = (x: number, y: number, original?: Event) => {
        const now = Date.now(), lt = lastTap.current;
        const isTouch = !!original && original.type.startsWith('touch');
        // a touch tap is followed by the browser's synthetic click; by then the camera may have moved, so drop it
        if (!isTouch && original && now - lt.t < 900 && lt.touch) return;
        lastTap.current = { t: now, x, y, touch: isTouch };
        const tol = pointer.current === 'touch' ? 20 : 0;
        let best: string | null = null, bd = Infinity;
        g.forEachNode((n, a) => {
          if (a.hidden) return;
          const d = sg!.getNodeDisplayData(n); if (!d) return;
          const p = sg!.graphToViewport({ x: a.x, y: a.y });
          const dist = Math.hypot(p.x - x, p.y - y);
          const reach = Math.max(tol, sg!.scaleSize(d.size) + (pointer.current === 'touch' ? 0 : 3));
          if (dist <= reach && dist < bd) { bd = dist; best = n; }
        });
        if (best) openPanel({ kind, id: Number(best) });
        else if (panel.value) openPanel(null);
      };
      sg.on('clickNode', ({ event }) => tap(event.x, event.y, event.original));
      sg.on('clickStage', ({ event }) => tap(event.x, event.y, event.original));
      sg.on('enterNode', ({ node }) => {
        if (pointer.current === 'touch') return;
        sel.current.hover = node; sg!.refresh({ skipIndexation: true }); if (box.current) box.current.style.cursor = 'pointer';
      });
      sg.on('leaveNode', () => { sel.current.hover = null; sg!.refresh({ skipIndexation: true }); if (box.current) box.current.style.cursor = ''; });
      sg.getCamera().on('updated', (st) => {
        if (sel.current.hover) { sel.current.hover = null; }
        if (Math.abs(Math.log(st.ratio / lastZoomRefresh.current)) > 0.08) { lastZoomRefresh.current = st.ratio; sg!.refresh({ skipIndexation: true }); } // node sizes depend on zoom
        const z = st.ratio < 0.5;
        if (z !== zoomedIn.current) { zoomedIn.current = z; sg!.refresh({ skipIndexation: true }); }
      });

      // zoomed-out cluster labels: passive text at each cluster's core centre (median x, median y), only beyond the default fit
      sg.on('afterRender', () => {
        const showClusters = sg!.getCamera().ratio > LABELS_ABOVE_RATIO && g.getAttribute('clusters')?.length > 1;
        const rects: { x0: number; y0: number; x1: number; y1: number }[] = [];
        const live = new Set<string>();
        for (const c of clusterStats(g)) {
          const el = clusterEls.current.get(c.name);
          if (!el) continue;
          live.add(c.name);
          el.hidden = !showClusters;
          if (!showClusters) continue;
          const p = sg!.graphToViewport({ x: c.mx, y: c.my });
          el.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
          el.dataset.vx = String(p.x); el.dataset.vy = String(p.y);
          const w = el.offsetWidth || 100;
          rects.push({ x0: p.x - w / 2 - 2, y0: p.y - 12, x1: p.x + w / 2 + 2, y1: p.y + 12 });
        }
        clusterEls.current.forEach((el, name) => { if (!live.has(name)) el.hidden = true; });
        clusterRects.current = rects;
        // node labels: placed here, after sigma has refreshed its matrix, so positions are exact (sigma draws with the PREVIOUS placement;
        // when a placement changes we render once more so the labels catch up)
        const { width, height } = sg!.getDimensions();
        const avoid: { x0: number; y0: number; x1: number; y1: number }[] = [...rects];
        if (isPhoneLayout()) avoid.push({ x0: width - 52, y0: 0, x1: width, y1: 52 }); // the (i) legend button
        const cands: LabelCand[] = [];
        g.forEachNode((n, a) => {
          const d = sg!.getNodeDisplayData(n);
          if (!d || d.hidden) return;
          const pr = prio(n, a);
          if (pr == null || !d.label) return;
          const p = sg!.graphToViewport({ x: a.x, y: a.y });
          cands.push({ key: n, x: p.x, y: p.y, r: sg!.scaleSize(d.size), text: d.label, prio: pr });
        });
        // on the phone the open sheet covers the bottom of the stage: place labels only in the part still visible
        const sheetEl = isPhoneLayout() ? document.querySelector<HTMLElement>('[data-testid=detail-panel]') : null;
        const visibleH = sheetEl ? Math.max(120, Math.min(height, sheetEl.offsetTop)) : height;
        const next = placeLabels(cands, width, visibleH, measure, avoid, 120, width < 600 ? 140 : 220);
        const sig = [...next.values()].map((l) => `${l.key}:${l.side}:${Math.round(l.x)},${Math.round(l.y)}`).join('|');
        placed.current = next;
        if (sig !== rectSig.current) { rectSig.current = sig; requestAnimationFrame(() => { if (sigma.current === sg) sg!.refresh({ skipIndexation: true }); }); }
      });
      sg.refresh();

      sigma.current = sg;
      window.__kg = {
        graph: g, renderer: sg, view,
        rampColor: (r: number) => rampColor(r, themeRef.current),
        nodeColor: (id: string) => (sg!.getNodeDisplayData(id) as any)?.color,
        bg: () => BG[themeRef.current],
        labelled: () => [...placed.current.keys()],
        labels: () => [...placed.current.values()].map((p) => ({ key: p.key, text: p.text, x: p.x, y: p.y, w: p.w })),
        minRadius: () => minSize.current,
        clusterNames: () => g.getAttribute('clusters'),
        clusterStats: () => clusterStats(g),
      };
      setPhase('ready');
      syncSelection();
    })().catch((e) => {
      if (dead) return;
      graph.current = null;
      setError(errText(e)); setCounts({ nodes: 0, edges: 0 }); setClusters([]); setPhase('ready');
    });
    return () => {
      dead = true;
      ro?.disconnect();
      sg?.kill();
      if (sigma.current === sg) { sigma.current = null; graph.current = null; }
      if (window.__kg) window.__kg.view = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, tick]);

  // ---- move the camera so the node sits centred in the part of the stage the sheet leaves free
  const centerOn = (key: string) => {
    const g = graph.current, sg = sigma.current;
    if (!g || !sg || !g.hasNode(key)) return;
    if (!box.current?.clientWidth) return;
    try { sg.resize(); } catch { return; }
    const a = g.getNodeAttributes(key);
    const { width, height } = sg.getDimensions();
    const sheetPx = isPhoneLayout() && panel.value && sheet.value === 'peek' ? peekPx() : 0;
    const target = { x: width / 2, y: (height - sheetPx) / 2 };
    const v = sg.graphToViewport({ x: a.x, y: a.y });
    const c = sg.viewportToFramedGraph({ x: width / 2 - (target.x - v.x), y: height / 2 - (target.y - v.y) });
    void sg.getCamera().animate({ x: c.x, y: c.y }, { duration: 320 });
  };

  // ---- selection follows the detail panel
  const syncSelection = () => {
    const g = graph.current, sg = sigma.current, p = panel.value;
    if (!g || !sg) return;
    const kind = view === 'items' ? 'item' : 'concept';
    const node = p && p.kind === kind && g.hasNode(String(p.id)) ? String(p.id) : null;
    const changed = node !== sel.current.node;
    if (!node) sel.current.hover = null;
    sel.current.node = node;
    sel.current.around = new Set(node ? g.neighbors(node) : []);
    sg.refresh({ skipIndexation: true });
    if (node && changed) centerOn(node);
  };
  useEffect(syncSelection, [panel.value, view]);

  // the sheet changing height (drag, snap) changes which part of the stage is visible: re-place labels
  useEffect(() => {
    const el = document.querySelector('[data-testid=detail-panel]');
    if (!el) return;
    const ro = new ResizeObserver(() => sigma.current?.refresh({ skipIndexation: true }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [panel.value ? 1 : 0, sheet.value]);

  // theme: recolour nodes and repaint
  useEffect(() => {
    const g = graph.current; if (!g) return;
    recolor(g, theme.value);
    sigma.current?.setSetting('labelColor', { color: INK[theme.value] });
    sigma.current?.refresh();
  }, [theme.value, counts.nodes]);

  // filters (from the URL)
  useEffect(() => {
    if (!graph.current) return;
    applyFilters(graph.current, filtersRef.current, view);
    sigma.current?.refresh();
    if (sel.current.node && graph.current.getNodeAttribute(sel.current.node, 'hidden')) openPanel(null);
  }, [fkey, phase]);

  // marking an item updates the graph in place
  const ev = statusEvent.value;
  useEffect(() => {
    const g = graph.current;
    if (!ev || !g) return;
    if (view === 'items') {
      if (!g.hasNode(String(ev.id))) return;
      const n = String(ev.id);
      const ring: Ring = ev.status === 'understood' ? 'known' : null;
      g.mergeNodeAttributes(n, { status: ev.status, dimmed: DIMMED.includes(ev.status as Status), ring, label: itemLabel(g.getNodeAttribute(n, 'baseLabel'), ev.status) });
      applyRing(g, theme.value);
      applyFilters(g, filtersRef.current, view);
      sigma.current?.refresh();
    } else {
      // knowledge changed: refetch just the levels
      getConceptGraph().then((d) => {
        if (graph.current !== g) return;
        for (const c of d.nodes) {
          const k = String(c.id);
          if (g.hasNode(k)) g.mergeNodeAttributes(k, { level: c.level, ring: c.level, status: c.level ?? 'unknown', label: conceptLabel(c.name, c.level) });
        }
        applyRing(g, theme.value);
        applyFilters(g, filtersRef.current, view);
        sigma.current?.refresh();
      }, () => undefined);
    }
  }, [ev?.n]);

  const setView = (v: Mode) => {
    openPanel(null);
    const nq = new URLSearchParams(route.value.query);
    if (v === 'concepts') nq.set('view', 'concepts'); else nq.delete('view');
    const s = nq.toString();
    location.hash = `#/graph${s ? '?' + s : ''}`;
  };
  const set = (k: keyof Filters) => (e: Event) => setQuery({ [k]: (e.target as HTMLSelectElement).value });

  // ---- search
  const entries = useMemo<SearchEntry[]>(() => {
    const g = graph.current;
    if (!g || phase !== 'ready') return [];
    return g.mapNodes((n, a) => ({ key: n, name: a.fullTitle as string, aliases: (a.aliases as string[]) ?? [], weight: (a.nItems as number) ?? a.size }));
  }, [phase, counts.nodes, view]);
  const pick = (key: string) => {
    const g = graph.current; if (!g) return;
    if (g.getNodeAttribute(key, 'hidden')) setQuery({ genre: '', status: '', known: '' });
    openPanel({ kind: view === 'items' ? 'item' : 'concept', id: Number(key) });
    setTimeout(() => centerOn(key), 0);
  };

  // ---- cluster chips: focus one cluster (camera to its core, the rest dimmed) or go back to the default fit
  const DEFAULT_CAM = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
  const flyTo = (name: string) => {
    const sg = sigma.current, g = graph.current; if (!sg || !g) return;
    const st = clusterStats(g).find((c) => c.name === name);
    if (!st) return;
    const { width, height } = sg.getDimensions();
    const a = sg.graphToViewport({ x: st.x0, y: st.y0 }, { cameraState: DEFAULT_CAM }), b = sg.graphToViewport({ x: st.x1, y: st.y1 }, { cameraState: DEFAULT_CAM });
    const bw = Math.abs(b.x - a.x) || 1, bh = Math.abs(b.y - a.y) || 1;
    const sheetPx = isPhoneLayout() && panel.value && sheet.value === 'peek' ? peekPx() : 0;
    const padX = Math.max(30, bw * 0.3), padY = Math.max(30, bh * 0.3);
    const ratio = Math.min(1, Math.max(0.1, Math.max((bw + 2 * padX) / width, (bh + 2 * padY) / Math.max(120, height - sheetPx))));
    const c = sg.viewportToFramedGraph({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, { cameraState: DEFAULT_CAM });
    void sg.getCamera().animate({ x: c.x, y: c.y, ratio }, { duration: 450 });
  };
  useEffect(() => {
    const sg = sigma.current, g = graph.current;
    if (!sg || !g || phase !== 'ready') return;
    const f = filters.cluster;
    const names = f ? g.nodes().filter((n) => g.getNodeAttribute(n, 'cluster') === f) : g.nodes();
    top.current = new Set(names.filter((n) => g.hasNodeAttribute(n, 'nItems')).sort((x, y) => g.getNodeAttribute(y, 'nItems') - g.getNodeAttribute(x, 'nItems') || Number(x) - Number(y)).slice(0, TOP_CONCEPTS));
    sg.refresh({ skipIndexation: true });
    if (f) flyTo(f);
    else if (prevFocus.current) void sg.getCamera().animate(DEFAULT_CAM, { duration: 450 });
    prevFocus.current = f;
  }, [filters.cluster, phase]);
  const chooseCluster = (name: string) => setQuery({ cluster: filters.cluster === name ? '' : name });

  const kindWord = view === 'items' ? 'papers' : 'concepts';

  const compact = useMedia('(max-width: 600px)');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [hint, setHint] = useState(() => { try { return !localStorage.getItem('kg-hint-seen'); } catch { return false; } });
  const chipRow = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState(false);
  useEffect(() => { const el = chipRow.current; if (el) setFade(el.scrollWidth > el.clientWidth + 2); }, [clusters.length, compact]);
  useEffect(() => { if (panel.value) { setSearchOpen(false); setFiltersOpen(false); } }, [panel.value]);
  const dismissHint = () => { setHint(false); try { localStorage.setItem('kg-hint-seen', '1'); } catch { /* ignore */ } };
  useEffect(() => { if (!(hint && compact && view === 'concepts' && phase === 'ready')) return; const t = setTimeout(dismissHint, 9000); return () => clearTimeout(t); }, [hint, compact, view, phase]);
  const activeFilters = view === 'items' ? (filters.genre ? 1 : 0) + (filters.status ? 1 : 0) : filters.known ? 1 : 0;
  const kindToggle = (
    <div class="toggle" role="group" aria-label="Graph kind">
      <button class={`btn seg ${view === 'items' ? 'on' : ''}`} data-testid="view-items" aria-pressed={view === 'items'} onClick={() => setView('items')}>Papers</button>
      <button class={`btn seg ${view === 'concepts' ? 'on' : ''}`} data-testid="view-concepts" aria-pressed={view === 'concepts'} onClick={() => setView('concepts')}>Concepts</button>
    </div>
  );
  const chips = clusters.length > 1 && (
    <div ref={chipRow} class={`chips-bar ${compact ? 'scroll' : ''} ${compact && fade ? 'fade' : ''}`} role="group" aria-label="Clusters" data-testid="cluster-chips">
      <button class={`btn chip-btn ${filters.cluster ? '' : 'on'}`} data-testid="cluster-all" aria-pressed={!filters.cluster} onClick={() => setQuery({ cluster: '' })}>All</button>
      {clusters.map((c) => (
        <button key={c} class={`btn chip-btn ${filters.cluster === c ? 'on' : ''}`} data-testid="cluster-chip" data-cluster={c} aria-pressed={filters.cluster === c} title={c} onClick={() => chooseCluster(c)}>{shortCluster(c)}</button>
      ))}
    </div>
  );
  const filterSelects = view === 'items' ? (
    <>
      <label class="field"><span class="field-label">Genre</span>
        <select data-testid="filter-genre" value={filters.genre} onChange={set('genre')}>
          <option value="">All genres</option>{meta?.genres.map((s) => <option key={s}>{s}</option>)}
        </select></label>
      <label class="field"><span class="field-label">Status</span>
        <select data-testid="filter-status" value={filters.status} onChange={set('status')}>
          <option value="">Any status</option>
          {(['unread', 'reading', 'read', 'understood', 'too_hard'] as const).map((s) => <option key={s} value={s}>{STATUS_WORD[s]}</option>)}
        </select></label>
    </>
  ) : (
    <label class="field"><span class="field-label">What you know</span>
      <select data-testid="filter-known" value={filters.known} onChange={set('known')}>
        <option value="">Any knowledge</option>
        <option value="known">Known</option>
        <option value="partial">Partly known</option>
        <option value="unknown">Not yet known</option>
      </select></label>
  );

  return (
    <div class={`graph-view ${panel.value ? 'has-panel' : ''}`}>
      <h1 class="sr-only">Graph</h1>
      <div class={`graph-bar ${compact ? 'compact' : ''}`} data-testid="graph-bar">
        {compact ? (
          <div class="bar-row1">
            {searchOpen ? (
              <>
                <GraphSearch key={view} entries={entries} kind={kindWord} onPick={(k) => { setSearchOpen(false); pick(k); }} autoFocus onClose={() => setSearchOpen(false)} />
                <button class="icon-btn" data-testid="search-close" aria-label="Close search" onClick={() => setSearchOpen(false)}>
                  <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
                </button>
              </>
            ) : (
              <>
                {kindToggle}
                <button class="icon-btn" data-testid="search-open" aria-label={`Search ${kindWord}`} onClick={() => { setFiltersOpen(false); setSearchOpen(true); }}>
                  <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.9" /><path d="M16 16l4.5 4.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" /></svg>
                </button>
                <button class="icon-btn" data-testid="filters-open" aria-label={`Filters${activeFilters ? `, ${activeFilters} active` : ''}`} aria-expanded={filtersOpen} aria-controls="filters-sheet" onClick={() => setFiltersOpen(!filtersOpen)}>
                  <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" /></svg>
                  {activeFilters > 0 && <span class="badge" aria-hidden="true">{activeFilters}</span>}
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            {kindToggle}
            <GraphSearch key={view} entries={entries} kind={kindWord} onPick={pick} />
          </>
        )}
        {chips}
        {compact ? (
          filtersOpen && (
            <div class="filters-sheet" id="filters-sheet" role="dialog" aria-label="Filters" data-testid="filters-sheet" onKeyDownCapture={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setFiltersOpen(false); } }}>
              <div class="filters filters-stack">{filterSelects}</div>
              <button class="btn primary" data-testid="filters-done" onClick={() => setFiltersOpen(false)}>Done</button>
            </div>
          )
        ) : (
          <div class={`filters ${view === 'concepts' ? 'filters-1' : 'filters-2'}`}>{filterSelects}</div>
        )}
      </div>
      <div class="graph-body">
        <div class="graph-stage" ref={stage}>
          <div class="graph-canvas" data-testid="graph-container" ref={box} aria-label={view === 'items' ? 'Graph of papers' : 'Graph of concepts'} role="img" />
          {hint && compact && view === 'concepts' && phase === 'ready' && !error && (
            <div class="toast" role="status" data-testid="graph-hint">
              <span>Tap a cluster above to zoom in · search to jump to a concept</span>
              <button class="toast-x" data-testid="hint-dismiss" aria-label="Dismiss hint" onClick={dismissHint}>
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" /></svg>
              </button>
            </div>
          )}
          <div class="cluster-layer" aria-hidden="true">
            {clusters.map((c) => (
              <span key={c} hidden class="cluster-label" data-testid="cluster-label" data-cluster={c}
                ref={(el) => { if (el) clusterEls.current.set(c, el); else clusterEls.current.delete(c); }}>{shortCluster(c)}</span>
            ))}
          </div>
          {error && <div class="graph-msg"><ErrorBox message={error} retry={() => setTick((t) => t + 1)} /></div>}
          {!error && phase !== 'ready' && (
            <p class="graph-msg muted" role="status" data-testid="graph-loading">
              {phase === 'layout' ? `Laying out ${counts.nodes} ${kindWord}…` : 'Loading the graph…'}
            </p>
          )}
          {empty && !error && <p class="graph-msg muted">Nothing to draw yet. Ingest some papers first.</p>}
          {!error && (
            <>
            <button class="legend-toggle" data-testid="legend-toggle" aria-expanded={legendOpen} aria-controls="graph-legend" onClick={() => setLegendOpen(!legendOpen)}>
              <span class="sr-only">{legendOpen ? 'Hide legend' : 'Show legend'}</span>
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8" /><path d="M12 11v6M12 7.5v.01" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
            </button>
            <div class={`legend ${legendOpen ? 'open' : ''}`} id="graph-legend" data-testid="legend">
              <div class="legend-ramp" style={{ background: rampGradient(theme.value) }} aria-hidden="true" />
              <div class="legend-ends"><span>{view === 'items' ? 'Easier' : 'Basic'}</span><span>{view === 'items' ? 'Harder' : 'Advanced'}</span></div>
              <p class="legend-note">
                Size = {view === 'items' ? 'teachability' : 'papers using it'} · dashed = weak link
                · {view === 'items' ? 'ring = understood' : 'ring = known'} · {counts.nodes} nodes
              </p>
            </div>
            </>
          )}
        </div>
        <DetailPanel />
      </div>
    </div>
  );
}
