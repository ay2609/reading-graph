import { lazy, Suspense } from 'preact/compat';
import { lastGraphHash, lastTab, route, theme, toggleTheme } from './store';
import { NextView } from './views/Next';
import { GraphView } from './views/Graph';
import { ItemPage, ConceptPage } from './views/Detail';
import { ReviewView } from './views/Review';
import { Loading } from './lib/ui';

const Reader = lazy(() => import('./views/Reader'));

const TABS: { name: 'next' | 'graph' | 'review'; label: string; icon: string }[] = [
  { name: 'next', label: 'Next up', icon: 'M5 12h14M13 6l6 6-6 6' },
  { name: 'graph', label: 'Graph', icon: 'M6 7a2 2 0 1 0 0-.01M18 5a2 2 0 1 0 0-.01M17 18a2 2 0 1 0 0-.01M7.7 8.3l8.6-2M7 9l9 8' },
  { name: 'review', label: 'Review', icon: 'M5 12.5l4.5 4.5L19 7' },
];

export function App() {
  const r = route.value;
  const active = r.name === 'item' || r.name === 'concept' || r.name === 'read' ? lastTab.value : r.name;
  const reading = r.name === 'read';
  return (
    <div class={`app ${reading ? 'app-reading' : ''}`}>
      {!reading && (
        <header class="rail">
          <a class="brand" href="#/next" aria-label="Reading Graph, home">
            <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="17" r="3" fill="var(--c0)" /><circle cx="12" cy="7" r="3.6" fill="var(--c2)" /><circle cx="19" cy="14" r="2.6" fill="var(--c4)" /><path d="M7.4 15.2l3-6M15.4 8.8l2.4 3" stroke="var(--text-2)" stroke-width="1.3" fill="none" /></svg>
            <span>Reading Graph</span>
          </a>
          <nav class="tabs" aria-label="Main">
            {TABS.map((t) => (
              <a key={t.name} href={t.name === 'graph' ? lastGraphHash.value : `#/${t.name}`} data-testid={`nav-${t.name}`} class={`tab ${active === t.name ? 'on' : ''}`} aria-current={active === t.name ? 'page' : undefined}>
                <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d={t.icon} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
                <span>{t.label}</span>
              </a>
            ))}
          </nav>
          <button class="theme" data-testid="theme-toggle" onClick={toggleTheme} aria-label={theme.value === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}>
            <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
              {theme.value === 'dark'
                ? <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
                : <g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4" /></g>}
            </svg>
          </button>
        </header>
      )}
      <main id="main" class={`main main-${r.name}`}>
        {r.name === 'next' && <NextView />}
        {r.name === 'graph' && <GraphView view={r.query.get('view') === 'concepts' ? 'concepts' : 'items'} />}
        {r.name === 'item' && r.id != null && <ItemPage id={r.id} />}
        {r.name === 'concept' && r.id != null && <ConceptPage id={r.id} />}
        {r.name === 'review' && <ReviewView />}
        {r.name === 'read' && r.id != null && <Suspense fallback={<Loading what="reader" />}><Reader id={r.id} /></Suspense>}
      </main>
    </div>
  );
}
