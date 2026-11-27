// 產生 AlgoBoard 圖示（不需要任何套件）：
//   node scripts/make-icons.mjs         → build/icon.png（1024×1024，再交給 `tauri icon` 產生各尺寸）
//   node scripts/make-icons.mjs --tray  → src-tauri/icons/tray-template.png（macOS 選單列用的黑白圖示）
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(w, h, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 以 0..1 的座標描述圖形，依序疊上去（後面的蓋前面）
function render(size, shapes, ss = 4) {
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size, y = (py + (sy + 0.5) / ss) / size;
          let c = null;
          for (const s of shapes) if (s.hit(x, y)) c = s.color;
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += c[3]; }
        }
      }
      const n = ss * ss, i = (py * size + px) * 4;
      // 預先相乘的平均，再還原成一般 RGBA
      const A = a / n;
      out[i] = A ? Math.round(r / n * 255 / A) : 0;
      out[i + 1] = A ? Math.round(g / n * 255 / A) : 0;
      out[i + 2] = A ? Math.round(b / n * 255 / A) : 0;
      out[i + 3] = Math.round(A);
    }
  }
  return out;
}
const rgba = (hex, al = 255) => {
  const n = parseInt(hex.slice(1), 16);
  const f = al / 255;
  return [((n >> 16) & 255) * f, ((n >> 8) & 255) * f, (n & 255) * f, al]; // 預先相乘
};
const roundRect = (x0, y0, x1, y1, r) => (x, y) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + r, Math.min(x1 - r, x)), cy = Math.max(y0 + r, Math.min(y1 - r, y));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const rect = (x0, y0, x1, y1) => (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const frame = (x0, y0, x1, y1, t) => (x, y) => rect(x0, y0, x1, y1)(x, y) && !rect(x0 + t, y0 + t, x1 - t, y1 - t)(x, y);
const tri = (ax, ay, bx, by, cx, cy) => (x, y) => {
  const s = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry);
  const d1 = s(x, y, ax, ay, bx, by), d2 = s(x, y, bx, by, cx, cy), d3 = s(x, y, cx, cy, ax, ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
};

// 圖示：深色圓角方塊 + 四格陣列（第二格高亮）+ 下方黃色指標箭頭
function appIcon(size) {
  const white = rgba('#ffffff'), yellow = rgba('#fdd835'), bg = rgba('#1f2937');
  const shapes = [{ hit: roundRect(0.08, 0.08, 0.92, 0.92, 0.2), color: bg }];
  const x0 = 0.17, cw = 0.165, y0 = 0.3, y1 = 0.48, t = 0.022;
  for (let i = 0; i < 4; i++) {
    const a = x0 + i * cw, b = a + cw;
    if (i === 1) shapes.push({ hit: rect(a, y0, b, y1), color: yellow });
    shapes.push({ hit: frame(a, y0, b + (i === 3 ? 0 : t), y1, t), color: white });
  }
  const cx = x0 + 1.5 * cw;
  shapes.push({ hit: tri(cx, 0.53, cx - 0.075, 0.63, cx + 0.075, 0.63), color: yellow });
  shapes.push({ hit: rect(cx - 0.022, 0.62, cx + 0.022, 0.76), color: yellow });
  return render(size, shapes);
}

// 選單列圖示（macOS template：只用黑色 + 透明度）
function trayIcon(size) {
  const k = rgba('#000000');
  const shapes = [];
  const x0 = 0.06, cw = 0.22, y0 = 0.12, y1 = 0.46, t = 0.08;
  for (let i = 0; i < 4; i++) {
    const a = x0 + i * cw;
    shapes.push({ hit: frame(a, y0, a + cw + (i === 3 ? 0 : t * 0.5), y1, t), color: k });
  }
  const cx = x0 + 1.5 * cw;
  shapes.push({ hit: tri(cx, 0.52, cx - 0.16, 0.72, cx + 0.16, 0.72), color: k });
  shapes.push({ hit: rect(cx - 0.05, 0.7, cx + 0.05, 0.94), color: k });
  return render(size, shapes);
}

if (process.argv.includes('--tray')) {
  mkdirSync('src-tauri/icons', { recursive: true });
  writeFileSync('src-tauri/icons/tray-template.png', png(44, 44, trayIcon(44)));
  console.log('wrote src-tauri/icons/tray-template.png');
} else {
  mkdirSync('build', { recursive: true });
  writeFileSync('build/icon.png', png(1024, 1024, appIcon(1024)));
  console.log('wrote build/icon.png');
}
