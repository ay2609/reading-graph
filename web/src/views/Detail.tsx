import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { errText, getConcept, getItem, setOverride, setState, type Axis, type ConceptRef, type ItemDetail, type Neighbour, type Status } from '../api';
import { useAsync } from '../lib/hooks';
import { ErrorBox, Loading, Marker, PanelCtx, Ref, rankWords, statusLabel } from '../lib/ui';
import { announceStatus, openPanel, panel, panelBack, panelHistory, sheet } from '../store';
import { cleanName } from '../lib/text';

const STATUSES: Status[] = ['read', 'understood', 'too_hard', 'reading', 'unread'];
const AXES: { axis: Axis; label: string }[] = [
  { axis: 'diff_conceptual', label: 'Conceptual difficulty' },
  { axis: 'teachability', label: 'Teachability' },
  { axis: 'diff_linguistic', label: 'Language difficulty' },
  { axis: 'research_orientation', label: 'Research orientation' },
];

function StatusButtons({ item, onChange }: { item: ItemDetail; onChange: (s: Status) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const cur = item.state.status;
  const go = async (s: Status) => {
    setBusy(true); setErr('');
    try { await setState(item.id, s); announceStatus(item.id, s); onChange(s); }
    catch (e) { setErr(errText(e)); }
    setBusy(false);
  };
  return (
    <div class="status" role="group" aria-label="Your status for this item">
      <p class="status-now meta" data-testid="status-now">Status: <b>{statusLabel[cur]}</b></p>
      <div class="status-main">
        {STATUSES.slice(0, 3).map((s) => (
          <button key={s} class={`btn seg ${cur === s ? 'on' : ''}`} data-testid={`status-${s}`} aria-pressed={cur === s} disabled={busy} onClick={() => go(s)}>
            {statusLabel[s]}
          </button>
        ))}
      </div>
      <div class="status-sub">
        {STATUSES.slice(3).map((s) => (
          s === 'unread'
            ? <button key={s} class="btn quiet" data-testid="status-unread" disabled={busy || cur === 'unread'} onClick={() => go(s)}>Reset to unread</button>
            : <button key={s} class={`btn quiet ${cur === s ? 'on' : ''}`} data-testid={`status-${s}`} aria-pressed={cur === s} disabled={busy} onClick={() => go(s)}>{statusLabel[s]}</button>
        ))}
      </div>
      {err && <p class="state error" role="alert">{err}</p>}
    </div>
  );
}

function ScoreRow({ id, axis, label, score, onUpdate }: { id: number; axis: Axis; label: string; score: ItemDetail['scores'][Axis]; onUpdate: (s: ItemDetail['scores']) => void }) {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState('');
  const words = rankWords(axis, score.rank);
  const shown = score.override ?? score.value;
  const set = async (v: number | null) => {
    setErr('');
    try { onUpdate(await setOverride(id, axis, v)); setOpen(false); } catch (e) { setErr(errText(e)); }
  };
  return (
    <div class="score">
      <div class="score-head">
        <h3>{label}</h3>
        <span class="score-val">{shown != null ? `${shown} of 5` : 'n/a'}{score.override != null && <span class="muted"> (yours)</span>}</span>
      </div>
      {words && <p class="score-words">{words}</p>}
      {score.why && <p class="why-text">{score.why}</p>}
      <button class="btn quiet" aria-expanded={open} data-testid={`override-${axis}`} onClick={() => setOpen(!open)}>This score is wrong</button>
      {open && (
        <div class="picker" role="group" aria-label={`Your ${label} score, 1 to 5`}>
          {[1, 2, 3, 4, 5].map((n) => (
            <button key={n} class={`btn seg ${score.override === n ? 'on' : ''}`} aria-pressed={score.override === n} aria-label={`${n} of 5`} onClick={() => set(n)}>{n}</button>
          ))}
          {score.override != null && <button class="btn quiet" onClick={() => set(null)}>Use the model's</button>}
        </div>
      )}
      {err && <p class="state error" role="alert">{err}</p>}
    </div>
  );
}

function ConceptGroup({ title, list }: { title: string; list: ConceptRef[] }) {
  const [all, setAll] = useState(false);
  if (!list.length) return null;
  const shown = all ? list : list.slice(0, 8);
  return (
    <div class="group">
      <h3>{title} <span class="count">{list.length}</span></h3>
      <ul class="chips chips-links">
        {shown.map((c) => (
          <li key={c.id}>
            <Ref kind="concept" id={c.id} class={`chip chip-link chip-${c.level ?? 'unknown'}`} testid="concept-link">
              <Marker level={c.level} /><span>{c.name}</span>
              {c.level && <span class="sr-only">, {c.level}</span>}
            </Ref>
          </li>
        ))}
      </ul>
      {list.length > 8 && <button class="btn quiet" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
    </div>
  );
}

function NeighbourList({ title, list, hint }: { title: string; list: Neighbour[]; hint?: string }) {
  if (!list.length) return null;
  return (
    <div class="group">
      <h3>{title}</h3>
      {hint && <p class="muted small">{hint}</p>}
      <ul class="rows">
        {list.map((n) => (
          <li key={n.id}><Ref kind="item" id={n.id} class="row-link"><span class="serif">{n.title}</span>{n.flagged && <span class="tag">weak link</span>}</Ref></li>
        ))}
      </ul>
    </div>
  );
}

export function ItemDetailView({ id, asPanel }: { id: number; asPanel?: boolean }) {
  const { data, error, loading, reload, setData } = useAsync(() => getItem(id), [id]);
  const inPanel = useContext(PanelCtx);
  useEffect(() => { if (data && !asPanel) document.title = `${data.title} · Reading Graph`; }, [data, asPanel]);
  if (error) return <ErrorBox message={error} retry={reload} />;
  if (!data) return loading ? <Loading what="item" /> : null;
  const H = asPanel ? 'h2' : 'h1';
  const meta = [data.authors.slice(0, 3).map(cleanName).join(', ') + (data.authors.length > 3 ? ' et al.' : ''), data.year, data.venue].filter(Boolean).join(' · ');
  return (
    <article class="detail" data-testid="item-detail">
      <H class="title serif" data-testid="detail-title">{data.title}</H>
      <p class="meta">{meta}{data.genre && <> · <span>{data.genre}</span></>}</p>
      <StatusButtons item={data} onChange={(s) => setData({ ...data, state: { ...data.state, status: s } })} />
      <div class="actions">
        {data.has_pdf || data.has_text
          ? <a class="btn primary" href={`#/read/${data.id}`} data-testid="open-pdf">{data.has_pdf ? 'Open PDF' : 'Read text'}</a>
          : <span class="muted small">No PDF in your library</span>}
        {inPanel && <a class="btn" href={`#/item/${data.id}`} data-testid="open-page">Full page</a>}
      </div>
      {data.summary && <p class="summary serif">{data.summary}</p>}
      {!asPanel && <h2 class="sr-only">Scores, concepts and neighbours</h2>}
      <section class="block" aria-label="Scores">
        {AXES.map(({ axis, label }) => <ScoreRow key={axis} id={data.id} axis={axis} label={label} score={data.scores[axis]} onUpdate={(scores) => setData({ ...data, scores })} />)}
      </section>
      <section class="block" aria-label="Concepts">
        <ConceptGroup title="Introduces" list={data.concepts.introduces} />
        <ConceptGroup title="Uses" list={data.concepts.uses} />
        <ConceptGroup title="Assumes" list={data.concepts.assumes} />
      </section>
      <section class="block" aria-label="Neighbours">
        <NeighbourList title="Read first" list={data.before} hint="Papers this one builds on." />
        <NeighbourList title="Unlocks" list={data.after} />
        <NeighbourList title="Similar" list={data.similar} />
      </section>
      {data.abstract && <details class="abstract"><summary>Abstract</summary><p>{data.abstract}</p></details>}
    </article>
  );
}

export function ConceptDetailView({ id, asPanel }: { id: number; asPanel?: boolean }) {
  const { data, error, loading, reload } = useAsync(() => getConcept(id), [id]);
  useEffect(() => { if (data && !asPanel) document.title = `${data.name} · Reading Graph`; }, [data, asPanel]);
  if (error) return <ErrorBox message={error} retry={reload} />;
  if (!data) return loading ? <Loading what="concept" /> : null;
  const H = asPanel ? 'h2' : 'h1';
  const roles: [string, { id: number; title: string }[]][] = [['Introduced by', data.items.introduces], ['Used by', data.items.uses], ['Assumed by', data.items.assumes]];
  return (
    <article class="detail" data-testid="concept-detail">
      <H class="title serif" data-testid="detail-title">{data.name}</H>
      <p class="meta">
        {data.level ? <><Marker level={data.level} /> <span>{data.level === 'known' ? 'You know this' : 'Partly known'}</span></> : 'Not yet known'}
        {data.aliases.length > 0 && <> · also {data.aliases.slice(0, 3).join(', ')}</>}
      </p>
      {data.definition && <p class="summary serif">{data.definition}</p>}
      {!asPanel && <h2 class="sr-only">Related</h2>}
      <div class="actions">
        {data.wikidata_id && <a class="btn" href={`https://www.wikidata.org/wiki/${data.wikidata_id}`} target="_blank" rel="noreferrer">Wikidata</a>}
        {data.wikipedia_url && <a class="btn" href={data.wikipedia_url} target="_blank" rel="noreferrer">Wikipedia</a>}
      </div>
      {roles.map(([t, list]) => list.length > 0 && (
        <div class="group" key={t}>
          <h3>{t} <span class="count">{list.length}</span></h3>
          <ul class="rows">{list.map((i) => <li key={i.id}><Ref kind="item" id={i.id} class="row-link"><span class="serif">{i.title}</span></Ref></li>)}</ul>
        </div>
      ))}
      {([['Needs first', data.prereqs], ['Leads to', data.dependants]] as const).map(([t, list]) => list.length > 0 && (
        <div class="group" key={t}>
          <h3>{t} <span class="count">{list.length}</span></h3>
          <ul class="rows">{list.map((c) => <li key={c.id}><Ref kind="concept" id={c.id} class="row-link"><span>{c.name}</span>{c.flagged && <span class="tag">weak link</span>}</Ref></li>)}</ul>
        </div>
      ))}
    </article>
  );
}

export function ItemPage({ id }: { id: number }) {
  return (
    <div class="page narrow">
      <button class="btn quiet back" onClick={() => history.back()}>Back</button>
      <ItemDetailView id={id} />
    </div>
  );
}
export function ConceptPage({ id }: { id: number }) {
  return (
    <div class="page narrow">
      <button class="btn quiet back" onClick={() => history.back()}>Back</button>
      <ConceptDetailView id={id} />
    </div>
  );
}

/** Detail panel: a side panel on desktop, a bottom sheet on the phone (peek / full; drag the grip, or close). */
export function DetailPanel() {
  const p = panel.value;
  const el = useRef<HTMLElement>(null);
  const drag = useRef<{ y: number; h: number; moved: boolean; peek: number; full: number } | null>(null);
  if (!p) return null;
  const hist = panelHistory.value;
  const onDown = (e: PointerEvent) => {
    const a = el.current; if (!a || getComputedStyle(a).position !== 'absolute') return;
    const full = (a.parentElement?.clientHeight ?? 600) - 12;
    drag.current = { y: e.clientY, h: a.offsetHeight, moved: false, peek: Math.round(window.innerHeight * 0.45), full };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    a.classList.add('dragging');
  };
  const onMove = (e: PointerEvent) => {
    const d = drag.current, a = el.current; if (!d || !a) return;
    if (Math.abs(e.clientY - d.y) > 4) d.moved = true;
    if (d.moved) a.style.height = `${Math.max(48, Math.min(d.full, d.h - (e.clientY - d.y)))}px`;
  };
  const onUp = (e: PointerEvent) => {
    const d = drag.current, a = el.current; drag.current = null;
    if (!d || !a) return;
    a.classList.remove('dragging');
    if (!d.moved) { a.style.height = ''; sheet.value = sheet.value === 'peek' ? 'full' : 'peek'; return; }
    const h = d.h - (e.clientY - d.y);
    a.style.height = '';
    if (h < d.peek * 0.55) { openPanel(null); return; }
    sheet.value = h > (d.peek + d.full) / 2 ? 'full' : 'peek';
  };
  const grabbed = (e: KeyboardEvent) => { if (e.key === 'ArrowUp') sheet.value = 'full'; else if (e.key === 'ArrowDown') sheet.value = 'peek'; };
  return (
    <aside ref={el} class={`panel sheet-${sheet.value}`} data-testid="detail-panel" data-sheet={sheet.value} aria-label="Details">
      <PanelCtx.Provider value={true}>
        <div class="panel-bar">
          {hist.length > 0 && <button class="btn quiet panel-back" data-testid="panel-back" onClick={panelBack}>Back</button>}
          <button class="grip-btn" data-testid="sheet-grip" aria-label={sheet.value === 'peek' ? 'Expand details' : 'Shrink details'}
            onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onKeyDown={grabbed}>
            <span class="grip" aria-hidden="true" />
          </button>
          <button class="btn quiet" data-testid="panel-close" onClick={() => openPanel(null)}>Close</button>
        </div>
        <div class="panel-body" tabIndex={0}>
          {p.kind === 'item' ? <ItemDetailView key={`i${p.id}`} id={p.id} asPanel /> : <ConceptDetailView key={`c${p.id}`} id={p.id} asPanel />}
        </div>
      </PanelCtx.Provider>
    </aside>
  );
}
