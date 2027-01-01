import { useEffect, useRef, useState } from 'preact/hooks';
import { errText, getItem, getItemText, pdfUrl, type ItemDetail } from '../api';
import { ErrorBox, Loading } from '../lib/ui';

type PDFDoc = import('pdfjs-dist').PDFDocumentProxy;
type Mode = 'pdf' | 'text';
const ZOOMS = [{ id: 'fit', z: 1, label: 'Fit' }, { id: '1.5', z: 1.5, label: '1.5×' }, { id: '2', z: 2, label: '2×' }, { id: '3', z: 3, label: '3×' }] as const;
const MODE_KEY = 'kg-reader-mode';
const MAX_BACKING_PIXELS = 16_000_000; // iOS Safari caps a canvas near 16.7 M pixels

function pickMode(item: ItemDetail): Mode | null {
  let stored: string | null = null;
  try { stored = localStorage.getItem(MODE_KEY); } catch { /* private mode */ }
  const want: Mode = stored === 'pdf' || stored === 'text' ? stored : window.matchMedia('(max-width: 600px)').matches ? 'text' : 'pdf';
  if (want === 'text') return item.has_text ? 'text' : item.has_pdf ? 'pdf' : null;
  return item.has_pdf ? 'pdf' : item.has_text ? 'text' : null;
}

export default function Reader({ id }: { id: number }) {
  const [item, setItem] = useState<ItemDetail | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [page, setPage] = useState({ n: 1, of: 0 });
  const [zoom, setZoom] = useState<(typeof ZOOMS)[number]>(ZOOMS[0]);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    let dead = false;
    setErr(''); setItem(null);
    getItem(id).then((i) => { if (!dead) { setItem(i); setMode(pickMode(i)); } }, (e) => !dead && setErr(errText(e)));
    return () => { dead = true; };
  }, [id, tick]);

  const choose = (m: Mode) => {
    setMode(m);
    try { localStorage.setItem(MODE_KEY, m); } catch { /* ignore */ }
  };
  const back = () => (history.length > 1 ? history.back() : (location.hash = `#/item/${id}`));
  const none = item && !mode;

  return (
    <div class="reader" data-testid="reader" data-mode={mode ?? ''}>
      <div class="reader-bar">
        <h1 class="reader-title serif" title={item?.title}>{item?.title ?? ''}</h1>
        {item && (
          <div class="mode-toggle" role="group" aria-label="Reading mode">
            <button class={`btn seg ${mode === 'pdf' ? 'on' : ''}`} data-testid="mode-pdf" aria-pressed={mode === 'pdf'} disabled={!item.has_pdf} onClick={() => choose('pdf')}>PDF</button>
            <button class={`btn seg ${mode === 'text' ? 'on' : ''}`} data-testid="mode-text" aria-pressed={mode === 'text'} disabled={!item.has_text} onClick={() => choose('text')}>Text</button>
          </div>
        )}
      </div>
      {err && <div class="reader-msg"><ErrorBox message={err} retry={() => setTick((t) => t + 1)} /></div>}
      {!item && !err && <Loading what="reader" />}
      {none && (
        <div class="reader-msg state" data-testid="reader-none">
          <p>Nothing to read for this paper yet.</p>
        </div>
      )}
      {mode === 'pdf' && <PdfPane key={`p${id}`} id={id} zoom={zoom.z} onPage={(n, of) => setPage({ n, of })} />}
      {mode === 'text' && <TextPane key={`t${id}`} id={id} onProgress={setProgress} />}
      <div class="reader-foot">
        <button class="btn quiet" data-testid="reader-back" onClick={back}>Back</button>
        {mode === 'pdf' && (
          <>
            <p class="reader-page" data-testid="reader-page-indicator" aria-live="polite">{page.of ? `${page.n} / ${page.of}` : '…'}</p>
            <div class="zoom" role="group" aria-label="Zoom">
              {ZOOMS.map((z) => (
                <button key={z.id} class={`btn seg ${zoom.id === z.id ? 'on' : ''}`} data-testid={`zoom-${z.id}`} aria-pressed={zoom.id === z.id} aria-label={z.id === 'fit' ? 'Fit width' : `Zoom ${z.label}`} onClick={() => setZoom(z)}>{z.label}</button>
              ))}
            </div>
          </>
        )}
        {mode === 'text' && <p class="reader-page" data-testid="reader-page-indicator" aria-live="off">{Math.round(progress * 100)} %</p>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- PDF
function PdfPane({ id, zoom, onPage }: { id: number; zoom: number; onPage: (n: number, of: number) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDoc | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let dead = false;
    let loaded: PDFDoc | null = null;
    setError(''); setDoc(null);
    (async () => {
      const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      // whole-file fetch (no range requests) so the service worker can cache the opened PDF
      const task = pdfjs.getDocument({ url: pdfUrl(id), disableRange: true, disableStream: true });
      loaded = await task.promise;
      if (!dead) { setDoc(loaded); onPage(1, loaded.numPages); }
    })().catch((e: any) => {
      if (dead) return;
      console.warn('pdf open failed', e);
      setError(e?.status === 404 || e?.name === 'MissingPDFException' ? 'No PDF for this paper.' : "Couldn't open this PDF. Try again, or switch to Text.");
    });
    return () => { dead = true; (loaded as any)?.destroy?.(); };
  }, [id, tick]);

  return (
    <div class="reader-scroll" ref={scroller} tabIndex={0} aria-label="PDF pages" data-zoom={zoom}>
      {error && <div class="reader-msg"><ErrorBox message={error} retry={() => setTick((t) => t + 1)} /></div>}
      {doc && <Pages doc={doc} id={id} zoom={zoom} scroller={scroller} onPage={(n) => onPage(n, doc.numPages)} />}
    </div>
  );
}

function Pages({ doc, id, zoom, scroller, onPage }: { doc: PDFDoc; id: number; zoom: number; scroller: { current: HTMLDivElement | null }; onPage: (n: number) => void }) {
  const key = `kg-page-${id}`;
  const jobs = useRef(new Map<number, { cancel: () => void; promise: Promise<unknown> }>());
  const pos = useRef({ fy: 0, fx: 0.5, first: true });

  useEffect(() => {
    const root = scroller.current!;
    let dead = false;
    const els = [...root.querySelectorAll<HTMLElement>('.rpage')];
    const cssW = Math.round(Math.min(root.clientWidth || 360, 920) * zoom);
    let io: IntersectionObserver | null = null;

    const render = async (el: HTMLElement) => {
      const n = Number(el.dataset.n);
      if (el.dataset.state) return;
      el.dataset.state = 'busy';
      const prev = jobs.current.get(n);
      if (prev) { prev.cancel(); await prev.promise.catch(() => undefined); }
      if (dead) return;
      const p = await doc.getPage(n);
      const base = p.getViewport({ scale: 1 });
      const scale = cssW / base.width;
      let dpr = Math.min(3, window.devicePixelRatio || 1); // backing scale: zoom x devicePixelRatio, capped at 3
      while (dpr > 1 && cssW * dpr * base.height * scale * dpr > MAX_BACKING_PIXELS) dpr -= 0.25;
      const vp = p.getViewport({ scale: scale * dpr });
      const c = el.querySelector('canvas')!;
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = `${cssW}px`; c.style.height = `${Math.floor(vp.height / dpr)}px`;
      el.style.width = c.style.width; el.style.height = c.style.height;
      c.dataset.backing = dpr.toFixed(2); c.dataset.css = String(cssW);
      c.removeAttribute('data-rendered');
      const task = p.render({ canvas: c, canvasContext: c.getContext('2d')!, viewport: vp });
      jobs.current.set(n, task);
      try { await task.promise; c.dataset.rendered = '1'; el.dataset.state = 'done'; }
      catch { delete el.dataset.state; } // cancelled by a zoom change: the new pass renders it again
    };
    const release = (el: HTMLElement) => {
      if (zoom <= 1 || el.dataset.state !== 'done') return;
      const c = el.querySelector('canvas')!;
      c.width = 1; c.height = 1; c.removeAttribute('data-rendered'); delete el.dataset.state;
    };

    (async () => {
      const p1 = await doc.getPage(1);
      const v1 = p1.getViewport({ scale: 1 });
      if (dead) return;
      for (const el of els) {
        delete el.dataset.state;
        el.style.width = `${cssW}px`;
        el.style.height = `${Math.round(cssW * (v1.height / v1.width))}px`;
        const c = el.querySelector('canvas')!;
        if (c.dataset.css) { c.style.width = `${cssW}px`; c.style.height = `${Math.round((cssW * Number(c.height)) / Math.max(1, Number(c.width)))}px`; } // stretch the old bitmap until the re-render lands
      }
      // keep the reader where it was: same place in the document, same horizontal centre
      if (pos.current.first) {
        let saved = 1;
        try { saved = Number(sessionStorage.getItem(key)) || 1; } catch { /* ignore */ }
        if (saved > 1 && els[saved - 1]) root.scrollTop = els[saved - 1].offsetTop;
        pos.current.first = false;
      } else {
        root.scrollTop = pos.current.fy * root.scrollHeight;
        root.scrollLeft = Math.max(0, pos.current.fx * root.scrollWidth - root.clientWidth / 2);
      }
      io = new IntersectionObserver((es) => { for (const e of es) { if (e.isIntersecting) void render(e.target as HTMLElement); else release(e.target as HTMLElement); } }, { root, rootMargin: '100% 0px' });
      els.forEach((e) => io!.observe(e));
    })();

    const onScroll = () => {
      const mid = root.scrollTop + root.clientHeight / 2;
      let cur = 1;
      for (const e of els) if (e.offsetTop <= mid) cur = Number(e.dataset.n);
      onPage(cur);
      pos.current.fy = root.scrollTop / Math.max(1, root.scrollHeight);
      pos.current.fx = (root.scrollLeft + root.clientWidth / 2) / Math.max(1, root.scrollWidth);
      try { sessionStorage.setItem(key, String(cur)); } catch { /* ignore */ }
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => { dead = true; io?.disconnect(); root.removeEventListener('scroll', onScroll); jobs.current.forEach((j) => j.cancel()); };
  }, [doc, zoom]);

  return (
    <div class="rpages">
      {Array.from({ length: doc.numPages }, (_, i) => (
        <div class="rpage" data-n={i + 1} key={i}>
          <canvas data-testid="reader-canvas" role="img" aria-label={`Page ${i + 1} of ${doc.numPages}`} />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------- Text
async function renderMarkdown(md: string): Promise<string> {
  const [{ marked }, purify] = await Promise.all([import('marked'), import('dompurify')]);
  const DOMPurify = purify.default;
  DOMPurify.removeAllHooks();
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('href')) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
  });
  const raw = marked.parse(md, { async: false, gfm: true }) as string;
  const frag = DOMPurify.sanitize(raw, { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'img', 'form', 'input', 'button', 'iframe', 'svg', 'math'], FORBID_ATTR: ['style', 'class', 'id'] }) as DocumentFragment;
  // headings sit under the reader's own <h1>: start at h2 and never skip a level
  let prev = 1;
  frag.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
    const level = Math.min(Math.max(2, Number(h.tagName[1])), prev + 1);
    prev = level;
    if (level !== Number(h.tagName[1])) {
      const n = document.createElement(`h${level}`);
      n.innerHTML = h.innerHTML;
      h.replaceWith(n);
    }
  });
  frag.querySelectorAll('th').forEach((th) => { // empty header cells are a markdown-conversion artefact; axe wants text in every <th>
    if (!th.textContent?.trim()) { const td = document.createElement('td'); td.innerHTML = th.innerHTML; th.replaceWith(td); }
  });
  frag.querySelectorAll('table').forEach((t) => {
    const w = document.createElement('div');
    w.className = 'table-wrap'; w.tabIndex = 0; w.setAttribute('role', 'region'); w.setAttribute('aria-label', 'Table');
    t.replaceWith(w); w.appendChild(t);
  });
  frag.querySelectorAll('pre').forEach((p) => { p.tabIndex = 0; });
  const div = document.createElement('div');
  div.appendChild(frag);
  return div.innerHTML;
}

function TextPane({ id, onProgress }: { id: number; onProgress: (p: number) => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const key = `kg-text-${id}`;

  useEffect(() => {
    let dead = false;
    setError(''); setHtml(null);
    getItemText(id).then(renderMarkdown).then(
      (h) => !dead && setHtml(h),
      (e) => { if (!dead) setError(e?.status === 404 ? 'No text for this paper.' : errText(e)); },
    );
    return () => { dead = true; };
  }, [id, tick]);

  useEffect(() => {
    const root = scroller.current;
    if (html == null || !root) return;
    try { root.scrollTop = Number(sessionStorage.getItem(key)) * (root.scrollHeight - root.clientHeight) || 0; } catch { /* ignore */ }
    const onScroll = () => {
      const f = root.scrollTop / Math.max(1, root.scrollHeight - root.clientHeight);
      onProgress(Math.min(1, Math.max(0, f)));
      try { sessionStorage.setItem(key, String(f)); } catch { /* ignore */ }
    };
    onScroll();
    root.addEventListener('scroll', onScroll, { passive: true });
    return () => root.removeEventListener('scroll', onScroll);
  }, [html]);

  return (
    <div class="reader-scroll" ref={scroller} tabIndex={0} aria-label="Paper text">
      {error && <div class="reader-msg"><ErrorBox message={error} retry={() => setTick((t) => t + 1)} /></div>}
      {html == null && !error && <Loading what="text" />}
      {html != null && <article class="reader-text" data-testid="reader-text" dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
}
