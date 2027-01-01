import { signal } from '@preact/signals';
import type { Status } from './api';

export type Theme = 'dark' | 'light';
const initial = (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark') as Theme;
export const theme = signal<Theme>(initial);
export const THEME_COLOR: Record<Theme, string> = { dark: '#14161a', light: '#f4f2ec' };

export function toggleTheme() {
  const t: Theme = theme.value === 'dark' ? 'light' : 'dark';
  theme.value = t;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', THEME_COLOR[t]);
  try { localStorage.setItem('kg-theme', t); } catch { /* private mode */ }
}

/** Fired after an item's status is saved, so the graph, lists and panels can follow. */
export const statusEvent = signal<{ id: number; status: Status; n: number } | null>(null);
let n = 0;
export const announceStatus = (id: number, status: Status) => { statusEvent.value = { id, status, n: ++n }; };

// ---- routing (hash based: works with the server's SPA fallback and inside the installed PWA)
export interface Route { name: 'next' | 'graph' | 'item' | 'concept' | 'review' | 'read'; id?: number; query: URLSearchParams }
export function parseHash(h = location.hash): Route {
  const [path, q = ''] = h.replace(/^#\/?/, '').split('?');
  const [name, id] = path.split('/');
  const known = ['next', 'graph', 'item', 'concept', 'review', 'read'];
  return { name: (known.includes(name) ? name : 'next') as Route['name'], id: id ? Number(id) : undefined, query: new URLSearchParams(q) };
}
export const route = signal<Route>(parseHash());

/** The main tab the user was last on, so item / concept pages highlight the tab they came from (not document.referrer). */
export type MainTab = 'next' | 'graph' | 'review';
export const lastTab = signal<MainTab>('next');
/** The graph's last hash (view + filters), so the Graph tab returns to it. */
export const lastGraphHash = signal('#/graph');
function track(r: Route) {
  if (r.name === 'next' || r.name === 'graph' || r.name === 'review') lastTab.value = r.name;
  if (r.name === 'graph') lastGraphHash.value = location.hash || '#/graph';
}
track(route.value);
addEventListener('hashchange', () => { route.value = parseHash(); track(route.value); });

/** Change query parameters of the current hash without adding a history entry (filters live in the URL). */
export function setQuery(patch: Record<string, string>) {
  const r = parseHash();
  const q = new URLSearchParams(r.query);
  for (const [k, v] of Object.entries(patch)) { if (v) q.set(k, v); else q.delete(k); }
  const qs = q.toString();
  history.replaceState(null, '', `#/${r.name}${r.id != null ? '/' + r.id : ''}${qs ? '?' + qs : ''}`);
  route.value = parseHash();
  track(route.value);
}

export interface Panel { kind: 'item' | 'concept'; id: number }
export const panel = signal<Panel | null>(null);
/** Panels the user came from inside the graph panel / sheet (chip navigation), newest last. */
export const panelHistory = signal<Panel[]>([]);
export function openPanel(p: Panel | null, how: 'replace' | 'push' = 'replace') {
  const cur = panel.value;
  if (!cur && p) sheet.value = 'peek';
  if (how === 'push' && cur && !(cur.kind === p?.kind && cur.id === p?.id)) panelHistory.value = [...panelHistory.value, cur];
  else if (how === 'replace') panelHistory.value = [];
  panel.value = p;
}
export function panelBack() {
  const h = panelHistory.value;
  if (!h.length) return;
  panelHistory.value = h.slice(0, -1);
  panel.value = h[h.length - 1];
}
/** Phone sheet height state: peek (about 45 % of the screen) or full. */
export const sheet = signal<'peek' | 'full'>('peek');
