import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import { openPanel } from '../store';

/** True inside the graph's detail panel: links then swap the panel instead of leaving the graph. */
export const PanelCtx = createContext(false);

export function Ref({ kind, id, children, class: cls, testid }: { kind: 'item' | 'concept'; id: number; children: ComponentChildren; class?: string; testid?: string }) {
  const inPanel = useContext(PanelCtx);
  return (
    <a class={cls} href={`#/${kind}/${id}`} data-testid={testid}
      onClick={(e) => { if (inPanel) { e.preventDefault(); openPanel({ kind, id }, 'push'); } }}>
      {children}
    </a>
  );
}

export function Marker({ level }: { level: 'known' | 'partial' | 'unknown' | null }) {
  const l = level ?? 'unknown';
  return (
    <svg class={`marker marker-${l}`} width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" />
      {l === 'known' && <path d="M4.3 7.3l2 2 3.4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />}
      {l === 'partial' && <path d="M7 1.5a5.5 5.5 0 0 0 0 11z" fill="currentColor" />}
    </svg>
  );
}

export function Loading({ what }: { what: string }) { return <p class="muted state" role="status">Loading {what}…</p>; }
export function ErrorBox({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div class="state error" role="alert">
      <p>{message}</p>
      {retry && <button class="btn" data-testid="retry" onClick={retry}>Retry</button>}
    </div>
  );
}

export const pct = (r: number | null | undefined) => (r == null ? null : Math.round(r * 100));
export function rankWords(axis: string, r: number | null): string | null {
  const p = pct(r);
  if (p == null) return null;
  switch (axis) {
    case 'diff_conceptual': return `Harder than ${p} % of your library`;
    case 'teachability': return `Easier to learn from than ${p} % of your library`;
    case 'diff_linguistic': return `Denser prose than ${p} % of your library`;
    default: return null;
  }
}
export const statusLabel: Record<string, string> = { unread: 'Unread', reading: 'Reading', read: 'Read', understood: 'Understood', too_hard: 'Too hard' };
