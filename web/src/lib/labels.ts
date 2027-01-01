// Greedy label placement: highest priority first, each label tries right / left / above / below of its node,
// is truncated with an ellipsis to fit the canvas, and is dropped when it would overlap an earlier label.
export interface LabelCand { key: string; x: number; y: number; r: number; text: string; prio: number }
export interface Placed { key: string; text: string; x: number; y: number; w: number; side: 'r' | 'l' | 't' | 'b' }
interface Rect { x0: number; y0: number; x1: number; y1: number }

const H = 16, PAD = 3, EDGE = 4;
export const MIN_VISIBLE = 10;
const hit = (a: Rect, b: Rect) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

export function fitText(text: string, maxW: number, measure: (t: string) => number): string | null {
  if (measure(text) <= maxW) return text;
  let s = text;
  while (s.length > MIN_VISIBLE) { // never show fewer than MIN_VISIBLE characters before the ellipsis: drop the label instead
    s = s.slice(0, -1);
    const base = s.trimEnd();
    if (base.length < MIN_VISIBLE) return null;
    const t = base + '…';
    if (measure(t) <= maxW) return t;
  }
  return null;
}

export function placeLabels(cands: LabelCand[], width: number, height: number, measure: (t: string) => number, avoid: Rect[] = [], maxLabels = 400, maxWidth = 260): Map<string, Placed> {
  const out = new Map<string, Placed>();
  const taken: Rect[] = [...avoid];
  const sorted = [...cands].sort((a, b) => b.prio - a.prio || a.key.localeCompare(b.key));
  for (const c of sorted) {
    if (out.size >= maxLabels) break;
    if (c.x < -c.r || c.y < -c.r || c.x > width + c.r || c.y > height + c.r) continue; // off screen
    const text0 = fitText(c.text, maxWidth, measure) ?? c.text;
    const full = measure(text0);
    const tries: ('r' | 'l' | 't' | 'b')[] = ['r', 'l', 't', 'b'];
    let done = false;
    for (const side of tries) {
      let x: number, y: number, maxW: number;
      if (side === 'r') { x = c.x + c.r + 4; y = c.y + 4; maxW = width - EDGE - x; }
      else if (side === 'l') { maxW = c.x - c.r - 4 - EDGE; x = c.x - c.r - 4 - Math.min(full, maxW); y = c.y + 4; }
      else { maxW = Math.min(full, 2 * Math.min(c.x - EDGE, width - EDGE - c.x)); x = c.x - Math.min(full, maxW) / 2; y = side === 't' ? c.y - c.r - 6 : c.y + c.r + 14; }
      const t = fitText(text0, maxW, measure);
      if (!t) continue;
      const w = Math.min(full, measure(t));
      if (side === 'l') x = c.x - c.r - 4 - w;
      if (side === 't' || side === 'b') x = c.x - w / 2;
      const rect = { x0: x - PAD, y0: y - 12 - 1, x1: x + w + PAD, y1: y + 4 + 1 };
      if (rect.x0 < EDGE - PAD || rect.x1 > width - EDGE + PAD || rect.y0 < EDGE - PAD || rect.y1 > height - EDGE + PAD) continue;
      if (taken.some((o) => hit(o, rect))) continue;
      taken.push(rect);
      out.set(c.key, { key: c.key, text: t, x, y, w, side });
      done = true;
      break;
    }
    void done;
  }
  return out;
}
export const LABEL_H = H;
