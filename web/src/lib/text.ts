// Small text helpers: LaTeX accent escapes in author names (pipeline data) -> real characters.

const ACCENTS: Record<string, string> = {
  '`': '̀', "'": '́', '^': '̂', '~': '̃', '"': '̈', '=': '̄', '.': '̇',
  u: '̆', v: '̌', H: '̋', c: '̧', k: '̨', r: '̊',
};
const LIGATURES: Record<string, string> = { ss: 'ß', o: 'ø', O: 'Ø', aa: 'å', AA: 'Å', ae: 'æ', AE: 'Æ', l: 'ł', L: 'Ł', i: 'ı', oe: 'œ', OE: 'Œ' };

/** `Joan Sol\`a` -> `Joan Solà`, `{\"o}` -> `ö`, `\'{\i}` -> `í`, `\c{c}` -> `ç`. Anything else loses its braces only. */
export function cleanName(s: string): string {
  let out = s;
  // \'{e}  \'e  \'{\i}  {\'e}
  out = out.replace(/\{?\\([`'^~"=.])\s*\{?\\?([A-Za-z])\}?\}?/g, (_m, acc: string, ch: string) => (ch === 'i' && acc !== '.' ? 'i' : ch) + ACCENTS[acc]);
  // \v{c}  \c{c}  \c c  \u{g}
  out = out.replace(/\{?\\([uvHckr])\s*\{([A-Za-z])\}\}?/g, (_m, acc: string, ch: string) => ch + ACCENTS[acc]);
  out = out.replace(/\{?\\([uvHckr])\s+([A-Za-z])\}?/g, (_m, acc: string, ch: string) => ch + ACCENTS[acc]);
  out = out.replace(/\{?\\(ss|aa|AA|ae|AE|oe|OE|[oOlLi])(?![A-Za-z])\s*\}?/g, (_m, l: string) => LIGATURES[l] ?? l);
  return out.replace(/[{}]/g, '').normalize('NFC');
}
