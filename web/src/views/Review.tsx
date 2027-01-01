import { useEffect, useRef, useState } from 'preact/hooks';
import { errText, getReviewQueue, judgeMerge, judgePrereq, type ReviewCard } from '../api';
import { useAsync } from '../lib/hooks';
import { ErrorBox, Loading } from '../lib/ui';

const said = (c: ReviewCard, v: boolean) => (c.kind === 'prereq' ? (v ? 'needed first' : 'not needed first') : v ? 'same concept' : 'different concepts');
const answerWord = (c: ReviewCard, v: boolean) => (c.kind === 'prereq' ? (v ? 'Yes, needed first' : 'No, not needed') : v ? 'Same concept' : 'Different');

function Card({ c, onAnswer }: { c: ReviewCard; onAnswer: (v: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [changing, setChanging] = useState(false);
  const decided = c.owner !== null;
  const open = !decided || changing;
  const go = async (v: boolean) => {
    setBusy(true); setErr('');
    try { await onAnswer(v); setChanging(false); } catch (e) { setErr(errText(e)); }
    setBusy(false);
  };
  const question = c.kind === 'prereq'
    ? <>Is <b>{c.a.name}</b> needed before <b>{c.b.name}</b>?</>
    : <>Are <b>{c.a.name}</b> and <b>{c.b.name}</b> the same concept?</>;
  return (
    <li class={`rcard ${decided ? 'decided' : ''} ${open ? '' : 'collapsed'}`} data-testid="review-card" data-decided={String(decided)} data-collapsed={String(!open)} data-kind={c.kind} data-a={c.a.id} data-b={c.b.id}>
      <h2 class="q">{question}</h2>
      {!open && (
        <div class="decision-line">
          <p class="decision" data-testid="card-decision">You said: <b>{answerWord(c, c.owner!)}</b></p>
          <button class="btn quiet" data-testid="card-change" aria-label={`Change your answer: ${c.a.name} and ${c.b.name}`} onClick={() => setChanging(true)}>Change</button>
        </div>
      )}
      {open && (
        <>
          <dl class="said">
            <div data-testid="pipeline-said"><dt>Pipeline</dt><dd>{said(c, c.pipeline)}</dd></div>
            <div data-testid="reviewer-said"><dt>Reviewer</dt><dd>{said(c, c.reviewer)}</dd></div>
          </dl>
          {c.note && <p class="note">{c.note}</p>}
          <div class="answers" role="group" aria-label={`Your answer, ${c.a.name} and ${c.b.name}`}>
            {[true, false].map((v) => (
              <button key={String(v)} class={`btn seg big ${c.owner === v ? 'on' : ''}`} data-testid={v ? 'answer-yes' : 'answer-no'} aria-pressed={c.owner === v} disabled={busy} onClick={() => go(v)}>
                {answerWord(c, v)}
              </button>
            ))}
          </div>
          {changing && <button class="btn quiet" onClick={() => setChanging(false)}>Keep my answer</button>}
        </>
      )}
      {err && <p class="state error" role="alert">{err}</p>}
    </li>
  );
}

export function ReviewView() {
  const q = useAsync(getReviewQueue, []);
  const [cards, setCards] = useState<ReviewCard[] | null>(null);
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => { document.title = 'Review · Reading Graph'; }, []);
  useEffect(() => { if (q.data) setCards(q.data.items); }, [q.data]);

  const answer = (i: number) => async (v: boolean) => {
    const c = cards![i];
    if (c.kind === 'prereq') await judgePrereq(c.a.id, c.b.id, v); else await judgeMerge(c.a.id, c.b.id, v);
    setCards((cs) => cs!.map((x, k) => (k === i ? { ...x, owner: v } : x)));
    // bring the next undecided card up so a run of answers is a run of taps
    if (c.owner === null) requestAnimationFrame(() => {
      const next = list.current?.querySelector<HTMLElement>('[data-decided="false"]');
      next?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  };
  const left = cards ? cards.filter((c) => c.owner === null).length : 0;

  return (
    <div class="page narrow">
      <div class="page-head">
        <h1>Review</h1>
        {cards && <p class="count-pill" aria-live="polite"><b data-testid="review-count">{left} left</b></p>}
      </div>
      <p class="lede">Places where the independent reviewer disagreed with the pipeline. Your answer becomes gold for the next evaluation.</p>
      {q.error && <ErrorBox message={q.error} retry={q.reload} />}
      {!cards && q.loading && <Loading what="review queue" />}
      {cards && cards.length === 0 && <p class="muted state">No disagreements to settle.</p>}
      {cards && cards.length > 0 && left === 0 && <p class="state">All settled. You can still change any answer below.</p>}
      {cards && <ol class="rcards" ref={list}>{cards.map((c, i) => <Card key={`${c.kind}-${c.a.id}-${c.b.id}`} c={c} onAnswer={answer(i)} />)}</ol>}
    </div>
  );
}
