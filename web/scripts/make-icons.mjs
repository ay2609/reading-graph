// Renders public/icons/*.png from the SVG mark (needs sharp; dev only).
import sharp from 'sharp';
import { readFileSync } from 'node:fs';

const mark = readFileSync('public/icons/icon.svg', 'utf8');
const inner = mark.replace(/^[\s\S]*?<rect[^>]*\/>/, '').replace('</svg>', '');
const full = (scale) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#14161a"/><g transform="translate(256 256) scale(${scale}) translate(-256 -256)">${inner}</g></svg>`;
const out = (name, svg, size) => sharp(Buffer.from(svg)).resize(size, size).png().toFile(`public/icons/${name}`);

await out('icon-192.png', mark, 192);
await out('icon-512.png', mark, 512);
await out('maskable-512.png', full(0.74), 512); // content inside the 80 % maskable safe zone, full-bleed background
await out('apple-touch-icon.png', full(0.9), 180);
console.log('icons written');
