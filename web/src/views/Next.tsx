import { useEffect, useState } from 'preact/hooks';
import { errText, getMeta, getNext, setState, type Next, type Pick } from '../api';
import { useAsync } from '../lib/hooks';
import { ErrorBox, Loading, Marker, Ref, pct } from '../lib/ui';
import { announceStatus } from '../store';

const LEVEL_WORD = { known: 'known', partial: 'partial', unknown: 'unknown' } as const;

function PickRow({ p, onMark }: { p: Pick; onMark: (id: number, s: 'read' | 'understood') => void }) {
  const it = p.item, w = p.why;
  const total = Number(/introduces (\d+) new/.exec(w.reason)?.[1] ?? 0);
  const more = Math.max(0, total - w.introduces.length);
  return (
    <li class="pick" data-testid="pick" data-item-id={it.id}>
      <h2 class="pick-title serif"><Ref kind="item" id={it.id} testid="pick-title">{it.title}</Ref></h2>
      <p class="meta">
        {[it.year, it.genre, pct(it.rank_conceptual) != null && `harder than ${pct(it.rank_conceptual)} % of your library`].filter(Boolean).join(' · ')}
      </p>
      <div class="why" data-testid="pick-why">
        <div class="why-line"><span class="why-k">Assumes</span>
          {w.assumes.length === 0
            ? <span class="muted"> nothing in particular</span>
            : <ul class="chips" data-testid="pick-assumes">
                {w.assumes.map((a) => (
                  <li key={a.id} class={`chip chip-${a.level}`} data-testid="assume" data-level={a.level}>
                    <Marker level={a.level} /><span>{a.name}</span>
                    <span class="chip-level" data-testid="assume-marker">{LEVEL_WORD[a.level]}</span>
                  </li>
                ))}
              </ul>}
        </div>
        <div class="why-line"><span class="why-k">Introduces</span>
          {w.introduces.length === 0
            ? <span class="muted"> nothing new</span>
            : <ul class="chips" data-testid="pick-introduces">
                {w.introduces.map((c) => <li key={c.id} class="chip chip-new" data-testid="introduce"><span>{c.name}</span></li>)}
                {more > 0 && <li class="chip chip-more" data-testid="introduce-more">+{more} more</li>}
              </ul>}
        </div>
        <p class="reason" data-testid="pick-reason">{w.reason}</p>
      </div>
      <div class="row-actions">
        <button class="btn primary" data-testid="pick-understood" onClick={() => onMark(it.id, 'understood')}>Understood</button>
        <button class="btn" data-testid="pick-read" onClick={() => onMark(it.id, 'read')}>Read</button>
        <Ref kind="item" id={it.id} class="btn">Details</Ref>
      </div>
    </li>
  );
}

export function NextView() {
  const [subfield, setSubfield] = useState('');
  const meta = useAsync(getMeta, []);
  const next = useAsync<Next>(() => getNext(8, subfield || undefined), [subfield]);
  const [err, setErr] = useState('');
  useEffect(() => { document.title = 'Next up · Reading Graph'; }, []);

  const mark = async (id: number, s: 'read' | 'understood') => {
    setErr('');
    try { await setState(id, s); announceStatus(id, s); next.reload(); }
    catch (e) { setErr(errText(e)); }
  };

  return (
    <div class="page">
      <div class="page-head">
        <h1>Next up</h1>
        <label class="field">
          <span class="sr-only">Subfield</span>
          <select data-testid="filter-subfield" value={subfield} onChange={(e) => setSubfield((e.target as HTMLSelectElement).value)}>
            <option value="">All subfields</option>
            {meta.data?.subfields.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      </div>
      {err && <p class="state error" role="alert">{err}</p>}
      {next.error && <ErrorBox message={next.error} retry={next.reload} />}
      {!next.data && next.loading && <Loading what="picks" />}
      {next.data && (
        <>
          {next.data.picks.length === 0
            ? <p class="muted state" data-testid="next-empty">Nothing left to suggest{subfield ? ' in this subfield' : ''}. Everything here is read, understood or marked too hard.</p>
            : <>
                <p class="lede">Chosen for what you already know. Each pick says what it assumes and what it adds.</p>
                <ol class="picks" data-testid="next-list">{next.data.picks.map((p) => <PickRow key={p.item.id} p={p} onMark={mark} />)}</ol>
              </>}
        </>
      )}
    </div>
  );
}
