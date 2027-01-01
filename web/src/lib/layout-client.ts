import type { LayoutInput } from './layout';

/** Runs the layout in a web worker (so the page stays responsive); falls back to the main thread. */
export function runLayout(input: LayoutInput): Promise<Float64Array> {
  return new Promise((resolve) => {
    const inline = () => import('./layout').then((m) => resolve(m.computeLayout(input)));
    let w: Worker | null = null;
    try {
      w = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<Float64Array>) => { resolve(e.data); w?.terminate(); };
      w.onerror = () => { w?.terminate(); void inline(); };
      w.postMessage(input);
    } catch { void inline(); }
  });
}
