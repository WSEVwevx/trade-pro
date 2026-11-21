// Draws the Trade Pro logo (the same paths as the in-app <Logo/>) into the PNG icons the PWA manifest needs.
// No image library: a tiny anti-aliased line rasteriser and PNG encoder. Run: node scripts/make-icons.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public', 'icons');
mkdirSync(out, { recursive: true });

const BG = [8, 9, 11], FG = [217, 161, 91]; // --bg, --accent
// Logo strokes in its 24×24 viewBox: M3 6 l9 5 9-5 -9 13 L3 6 z  and  M12 11 v8
const SEGS = [[3, 6, 12, 11], [12, 11, 21, 6], [21, 6, 12, 19], [12, 19, 3, 6], [12, 11, 12, 19]];

function draw(size, contentFrac, radiusFrac, mono = false) {
  const px = new Uint8Array(size * size * 4);
  const scale = (size * contentFrac) / 18, ox = size / 2 - 12 * scale, oy = size / 2 - 12.5 * scale; // logo spans x 3..21, y 6..19
  const half = (1.9 * scale) / 2, r = size * radiusFrac;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const cx = x + 0.5, cy = y + 0.5;
    // rounded-square background (radius 0 = full square for maskable icons)
    let bgA = 1;
    if (r > 0) { const dx = Math.max(r - cx, 0, cx - (size - r)), dy = Math.max(r - cy, 0, cy - (size - r)); bgA = Math.min(1, Math.max(0, r - Math.hypot(dx, dy) + 0.5)); }
    let d = Infinity;
    for (const [x1, y1, x2, y2] of SEGS) {
      const ax = ox + x1 * scale, ay = oy + y1 * scale, bx = ox + x2 * scale, by = oy + y2 * scale;
      const vx = bx - ax, vy = by - ay, t = Math.max(0, Math.min(1, ((cx - ax) * vx + (cy - ay) * vy) / (vx * vx + vy * vy)));
      d = Math.min(d, Math.hypot(cx - (ax + t * vx), cy - (ay + t * vy)));
    }
    const fg = Math.min(1, Math.max(0, half - d + 0.5));
    const i = (y * size + x) * 4;
    if (mono) { px[i] = px[i + 1] = px[i + 2] = 255; px[i + 3] = Math.round(255 * fg); continue; } // Android badge: alpha only
    for (let c = 0; c < 3; c++) px[i + c] = Math.round(BG[c] * (1 - fg) + FG[c] * fg);
    px[i + 3] = Math.round(255 * bgA);
  }
  return png(size, px);
}

function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; Buffer.from(rgba.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1); }
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, 'ascii'); data.copy(b, 8); b.writeUInt32BE(crc(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc(b) { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

const files = {
  'icon-192.png': draw(192, 0.62, 0.2),
  'icon-512.png': draw(512, 0.62, 0.2),
  'maskable-512.png': draw(512, 0.5, 0), // logo inside the 80% safe zone; the OS applies its own mask
  'apple-touch-icon.png': draw(180, 0.58, 0), // iOS rounds the corners itself
  'badge-96.png': draw(96, 0.8, 0, true), // monochrome status-bar badge
};
for (const [n, b] of Object.entries(files)) { writeFileSync(path.join(out, n), b); console.log(`public/icons/${n} ${b.length} bytes`); }
