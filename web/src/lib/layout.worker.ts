import { computeLayout, type LayoutInput } from './layout';

self.onmessage = (e: MessageEvent<LayoutInput>) => {
  const pos = computeLayout(e.data);
  (self as unknown as Worker).postMessage(pos, [pos.buffer]);
};
