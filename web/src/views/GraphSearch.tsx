import { useEffect, useMemo, useRef, useState } from 'preact/hooks';

export interface SearchEntry { key: string; name: string; aliases: string[]; weight: number }

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Rank entries for a query: name prefix, word prefix, substring; aliases count a little less. Exported for tests. */
export function searchEntries(entries: SearchEntry[], query: string, limit = 8): { e: SearchEntry; via: string | null }[] {
  const q = norm(query.trim());
  if (!q) return [];
  const scored: { e: SearchEntry; via: string | null; s: number }[] = [];
  for (const e of entries) {
    let best = Infinity, via: string | null = null;
    [e.name, ...e.aliases].forEach((nm, i) => {
      const t = norm(nm);
      const at = t.indexOf(q);
      if (at < 0) return;
      const s = (at === 0 ? 0 : t[at - 1] === ' ' || t[at - 1] === '-' ? 1 : 2) + (i > 0 ? 0.5 : 0);
      if (s < best) { best = s; via = i > 0 ? nm : null; }
    });
    if (best < Infinity) scored.push({ e, via, s: best });
  }
  scored.sort((a, b) => a.s - b.s || b.e.weight - a.e.weight || a.e.name.localeCompare(b.e.name));
  return scored.slice(0, limit).map(({ e, via }) => ({ e, via }));
}

export function GraphSearch({ entries, kind, onPick, autoFocus, onClose }: { entries: SearchEntry[]; kind: string; onPick: (key: string) => void; autoFocus?: boolean; onClose?: () => void }) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, []);
  const results = useMemo(() => searchEntries(entries, text), [entries, text]);
  const show = open && text.trim().length > 0;
  const choose = (i: number) => {
    const r = results[i]; if (!r) return;
    setText(r.e.name); setOpen(false); input.current?.blur();
    onPick(r.e.key);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((a) => Math.min(results.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
    else if (e.key === 'Escape') { if (open && text.trim()) setOpen(false); else onClose?.(); }
  };
  return (
    <div class="search" data-testid="graph-search">
      <label class="field"><span class="sr-only">Search {kind}</span>
        <input ref={input} class="search-input" type="search" inputMode="search" enterKeyHint="search" autocomplete="off" autocapitalize="off" spellcheck={false}
          placeholder={`Search ${kind}`} data-testid="search-input" value={text}
          {...({ role: 'combobox' } as Record<string, string>)} aria-expanded={show && results.length > 0} aria-controls="search-results" aria-autocomplete="list"
          aria-activedescendant={show && results[active] ? `sr-${results[active].e.key}` : undefined}
          onInput={(e) => { setText((e.target as HTMLInputElement).value); setActive(0); setOpen(true); }}
          onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 120)} onKeyDown={onKey} />
      </label>
      {show && (
        <ul class="search-results" id="search-results" role="listbox" aria-label={`Matching ${kind}`} data-testid="search-results">
          {results.length === 0 && <li class="search-none" role="presentation">No match</li>}
          {results.map((r, i) => (
            <li key={r.e.key} id={`sr-${r.e.key}`} role="option" aria-selected={i === active} class={`search-opt ${i === active ? 'on' : ''}`} data-testid="search-option"
              onMouseDown={(e) => e.preventDefault()} onClick={() => choose(i)}>
              <span class="search-name">{r.e.name}</span>
              {r.via && <span class="search-via">also “{r.via}”</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
