// Difficulty colour ramp: easy -> hard. One hue journey (green -> teal -> blue -> violet) whose
// luminance only ever falls, so it reads in grayscale and for colour-blind viewers.
export type Theme = 'dark' | 'light';

const STOPS: Record<Theme, string[]> = {
  dark: ['#b4ecc9', '#6fd3b9', '#4eb0dc', '#7f8cf0', '#a56ce0'],
  light: ['#2e9a63', '#1b8d8a', '#2878b8', '#4b55c2', '#7a2fb8'],
};

const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const toHex = (c: number[]) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

const toLin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLin = (l: number) => 255 * (l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055);

export function rampColor(rank: number, theme: Theme): string {
  const s = STOPS[theme];
  const t = Math.min(1, Math.max(0, rank)) * (s.length - 1);
  const i = Math.min(s.length - 2, Math.floor(t));
  const f = t - i, a = hex(s[i]), b = hex(s[i + 1]);
  // interpolate in linear light, so relative luminance is exactly monotone between monotone stops
  return toHex(a.map((v, k) => fromLin(toLin(v) + (toLin(b[k]) - toLin(v)) * f)));
}

export function mix(a: string, b: string, t: number): string {
  const x = hex(a), y = hex(b);
  return toHex(x.map((v, k) => v + (y[k] - v) * t));
}

/** CSS gradient for the legend, sampled from the same function the graph uses. */
export function rampGradient(theme: Theme): string {
  const n = 9;
  return `linear-gradient(90deg, ${Array.from({ length: n }, (_, i) => rampColor(i / (n - 1), theme)).join(', ')})`;
}

// ---- contrast helpers (canvas colours are invisible to axe, so the UI keeps its own 3:1 floor)
export function luminance(c: string): number {
  const [r, g, b] = hex(c).map(toLin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** A "read" node: same hue, desaturated, and faded toward the background only as far as `min`:1 contrast allows. */
export function dimColor(color: string, bg: string, min = 3.2): string {
  const [r, g, b] = hex(color);
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  let c = mix(color, toHex([y, y, y]), 0.5);
  const push = contrast(bg, '#000000') > contrast(bg, '#ffffff') ? '#000000' : '#ffffff'; // away from the background
  for (let t = 0.05; contrast(c, bg) < min && t <= 1; t += 0.05) c = mix(c, push, 0.05);
  let best = c;
  for (let t = 0.03; t <= 0.45; t += 0.03) {
    const f = mix(c, bg, t);
    if (contrast(f, bg) < min) break;
    best = f;
  }
  return best;
}
