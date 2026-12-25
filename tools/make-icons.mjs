import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'public', 'icons');
fs.mkdirSync(outDir, { recursive: true });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4); length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crcBuffer = Buffer.alloc(4); crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}
function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    rgba.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}
function segDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const wx = px - ax, wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  const dx = px - (ax + t * vx), dy = py - (ay + t * vy);
  return Math.hypot(dx, dy);
}
function roundedInside(nx, ny, radius) {
  const corner = (cx, cy) => {
    const dx = nx - cx, dy = ny - cy;
    return dx * dx + dy * dy <= radius * radius;
  };
  if (nx < radius && ny < radius) return corner(radius, radius);
  if (nx > 1 - radius && ny < radius) return corner(1 - radius, radius);
  if (nx < radius && ny > 1 - radius) return corner(radius, 1 - radius);
  if (nx > 1 - radius && ny > 1 - radius) return corner(1 - radius, 1 - radius);
  return true;
}

function makeIcon(size, maskable) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = maskable ? 0.62 : 0.72;
  const off = 0.5 - scale / 2;
  const thickness = 0.062;
  const segments = [
    [0.25, 0.84, 0.5, 0.16],
    [0.75, 0.84, 0.5, 0.16],
    [0.34, 0.58, 0.66, 0.58],
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const t = Math.max(0, Math.min(1, nx * 0.5 + ny * 0.5));
      const r = 109 + (41 - 109) * t;
      const g = 94 + (197 - 94) * t;
      const b = 255 + (246 - 255) * t;
      let alpha = maskable ? 255 : (roundedInside(nx, ny, 0.21) ? 255 : 0);
      if (!maskable && alpha === 0) {
        // soften the rounded edge slightly
        const inset = 0.008;
        if (roundedInside(nx, ny, 0.21 - inset)) alpha = 128;
      }
      let pr = r, pg = g, pb = b;
      const gx = (nx - off) / scale;
      const gy = (ny - off) / scale;
      if (gx >= -0.1 && gx <= 1.1 && gy >= -0.1 && gy <= 1.1) {
        let d = 10;
        for (const [ax, ay, bx, by] of segments) d = Math.min(d, segDist(gx, gy, ax, ay, bx, by));
        const coverage = 1 - smoothstep(thickness * 0.5 - 0.012, thickness * 0.5 + 0.012, d);
        if (coverage > 0) {
          pr = pr + (255 - pr) * coverage;
          pg = pg + (255 - pg) * coverage;
          pb = pb + (255 - pb) * coverage;
        }
      }
      // subtle highlight near the top left
      const shine = Math.max(0, 1 - Math.hypot(nx - 0.2, ny - 0.16) / 0.55) * 0.12;
      pr = Math.min(255, pr + 255 * shine);
      pg = Math.min(255, pg + 255 * shine);
      pb = Math.min(255, pb + 255 * shine);
      const index = (y * size + x) * 4;
      rgba[index] = Math.round(pr);
      rgba[index + 1] = Math.round(pg);
      rgba[index + 2] = Math.round(pb);
      rgba[index + 3] = Math.round(alpha);
    }
  }
  return encodePng(size, size, rgba);
}

const outputs = [
  ['icon-180.png', 180, false],
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true],
];
for (const [name, size, maskable] of outputs) {
  const png = makeIcon(size, maskable);
  fs.writeFileSync(path.join(outDir, name), png);
  console.log('wrote', name, png.length, 'bytes');
}
