#!/usr/bin/env node
// Generates extension/icons/icon{16,32,48,128}.png with no dependencies (zlib only).
//
// Brand mark: matte obsidian tile with a crisp neutral rim, a signal vermilion
// download arrow and an off-white tray bar. Shapes are supersampled for clean antialiasing.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export const SIZES = [16, 32, 48, 128];

const SUPERSAMPLE = 6;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type: none
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- vector shapes in normalized [0, 1] coordinates

function insideRoundedRect(px, py, x0, y0, x1, y1, radius) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = Math.min(Math.max(px, x0 + radius), x1 - radius);
  const cy = Math.min(Math.max(py, y0 + radius), y1 - radius);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function insideRect(px, py, x0, y0, x1, y1) {
  return px >= x0 && px <= x1 && py >= y0 && py <= y1;
}

function insideTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function insideArrow(px, py) {
  // Shaft.
  if (insideRect(px, py, 0.435, 0.195, 0.565, 0.475)) return true;
  // Geometric downward head.
  if (insideTriangle(px, py, 0.5, 0.675, 0.27, 0.435, 0.73, 0.435)) return true;
  return false;
}

function insideTray(px, py) {
  // Baseline bar with short side walls.
  if (insideRect(px, py, 0.23, 0.755, 0.77, 0.835)) return true;
  if (insideRect(px, py, 0.23, 0.685, 0.305, 0.835)) return true;
  if (insideRect(px, py, 0.695, 0.685, 0.77, 0.835)) return true;
  return false;
}

const TILE_FILL = [22, 22, 25]; // #161619 matte obsidian
const TILE_RIM = [64, 64, 72]; // #404048 crisp hairline rim
const ARROW_ACCENT = [224, 72, 38]; // #e04826 signal vermilion
const TRAY_LIGHT = [244, 244, 242]; // #f4f4f2 crisp off-white

export function renderIconPixels(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = SUPERSAMPLE * SUPERSAMPLE;
  // Crisp hairline rim (~1px at small sizes, ~2.2% at 128px).
  const rimWidth = Math.max(0.022, 0.95 / size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let covered = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const px = (x + (sx + 0.5) / SUPERSAMPLE) / size;
          const py = (y + (sy + 0.5) / SUPERSAMPLE) / size;
          if (!insideRoundedRect(px, py, 0.045, 0.045, 0.955, 0.955, 0.165)) continue;
          covered += 1;
          let color;
          if (insideArrow(px, py)) {
            color = ARROW_ACCENT;
          } else if (insideTray(px, py)) {
            color = TRAY_LIGHT;
          } else if (
            !insideRoundedRect(
              px,
              py,
              0.045 + rimWidth,
              0.045 + rimWidth,
              0.955 - rimWidth,
              0.955 - rimWidth,
              Math.max(0.04, 0.165 - rimWidth)
            )
          ) {
            color = TILE_RIM;
          } else {
            color = TILE_FILL;
          }
          r += color[0];
          g += color[1];
          b += color[2];
        }
      }
      const offset = (y * size + x) * 4;
      if (covered === 0) {
        rgba[offset] = 0;
        rgba[offset + 1] = 0;
        rgba[offset + 2] = 0;
        rgba[offset + 3] = 0;
      } else {
        rgba[offset] = Math.round(r / covered);
        rgba[offset + 1] = Math.round(g / covered);
        rgba[offset + 2] = Math.round(b / covered);
        rgba[offset + 3] = Math.round((covered / samples) * 255);
      }
    }
  }
  return rgba;
}

export function renderIconPng(size) {
  return encodePng(size, size, renderIconPixels(size));
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const outDir = path.join(root, "extension", "icons");
  mkdirSync(outDir, { recursive: true });
  for (const size of SIZES) {
    const png = renderIconPng(size);
    const file = path.join(outDir, `icon${size}.png`);
    writeFileSync(file, png);
    console.log(`wrote ${path.relative(root, file)} (${size}x${size}, ${png.length} bytes)`);
  }
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) main();
