// Generates icons/icon{16,48,128}.png — a rounded indigo square with a white check.
// Run once: node tools/make-icons.cjs
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");

const BG = [79, 70, 229]; // indigo-600
const FG = [255, 255, 255];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = c ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// Signed distance from point to segment, used to stroke the check mark.
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function render(size) {
  const r = size * 0.22;          // corner radius
  const stroke = size * 0.1;      // check thickness
  // Check mark vertices, in normalized units scaled to `size`.
  const p = (fx, fy) => [fx * size, fy * size];
  const [ax, ay] = p(0.28, 0.52), [bx, by] = p(0.44, 0.68), [cx, cy] = p(0.73, 0.34);

  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = x + 0.5, sy = y + 0.5;
      // Rounded-rect coverage via distance to the inset rect.
      const qx = Math.max(r - sx, sx - (size - r), 0);
      const qy = Math.max(r - sy, sy - (size - r), 0);
      const outside = Math.hypot(qx, qy) - r;
      const bgA = Math.max(0, Math.min(1, 0.5 - outside));
      if (bgA <= 0) continue;

      const d = Math.min(
        distToSegment(sx, sy, ax, ay, bx, by),
        distToSegment(sx, sy, bx, by, cx, cy)
      );
      const fgA = Math.max(0, Math.min(1, (stroke / 2 - d) + 0.5));

      const i = (y * size + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        px[i + ch] = Math.round(BG[ch] * (1 - fgA) + FG[ch] * fgA);
      }
      px[i + 3] = Math.round(bgA * 255);
    }
  }

  // PNG scanlines need a filter byte (0 = none) prepended to each row.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const dir = path.join(__dirname, "..", "icons");
fs.mkdirSync(dir, { recursive: true });
for (const size of [16, 48, 128]) {
  const file = path.join(dir, `icon${size}.png`);
  fs.writeFileSync(file, render(size));
  console.log("wrote", file);
}
