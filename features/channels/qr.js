// A small QR code encoder (ISO/IEC 18004): byte mode, error correction
// level M, versions 1 to 10 (up to 213 bytes), and a PNG writer. It exists
// because the POS hand-off shows the preorder link as a scannable image and
// the app takes no new dependency for it. qr.test.mjs compares the modules
// with matrices produced by an independent encoder.
import { crc32, deflateSync } from "node:zlib";

// Level M, per version: [error correction codewords per block,
// [blocks, data codewords]...].
const layout = [
  null,
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];
const centers = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];
const capacity = (version) =>
  layout[version]
    .slice(1)
    .reduce((sum, [blocks, size]) => sum + blocks * size, 0);

// GF(256) with the QR polynomial x^8+x^4+x^3+x^2+1.
const exp = new Uint8Array(512);
const log = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  exp[i] = x;
  log[x] = i;
  x <<= 1;
  if (x & 256) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
const multiply = (a, b) => (a && b ? exp[log[a] + log[b]] : 0);

function correction(data, count) {
  let generator = [1];
  for (let i = 0; i < count; i++) {
    const next = new Array(generator.length + 1).fill(0);
    for (let j = 0; j < generator.length; j++) {
      next[j] ^= generator[j];
      next[j + 1] ^= multiply(generator[j], exp[i]);
    }
    generator = next;
  }
  const rest = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift();
    rest.push(0);
    for (let j = 0; j < count; j++)
      rest[j] ^= multiply(generator[j + 1], factor);
  }
  return rest;
}

function codewords(bytes, version) {
  const size = capacity(version);
  const bits = [];
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, size * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8)
    data.push(bits.slice(i, i + 8).reduce((sum, bit) => (sum << 1) | bit, 0));
  for (let pad = 0xec; data.length < size; pad ^= 0xec ^ 0x11) data.push(pad);
  const [each, ...groups] = layout[version];
  const blocks = [];
  let at = 0;
  for (const [count, length] of groups)
    for (let i = 0; i < count; i++) {
      const block = data.slice(at, at + length);
      at += length;
      blocks.push({ block, check: correction(block, each) });
    }
  const out = [];
  const longest = Math.max(...blocks.map(({ block }) => block.length));
  for (let i = 0; i < longest; i++)
    for (const { block } of blocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < each; i++)
    for (const { check } of blocks) out.push(check[i]);
  return out;
}

const masks = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function bch(value, length, generator) {
  let rest = value << length;
  const top = 31 - Math.clz32(generator);
  for (let i = 31 - Math.clz32(rest); i >= top; i = 31 - Math.clz32(rest)) {
    rest ^= generator << (i - top);
    if (!rest) break;
  }
  return (value << length) | rest;
}

function frame(version) {
  const n = 17 + 4 * version;
  const cells = Array.from({ length: n }, () => new Array(n).fill(null));
  const set = (r, c, dark) => {
    if (r >= 0 && r < n && c >= 0 && c < n) cells[r][c] = dark;
  };
  const finder = (row, column) => {
    for (let r = -1; r <= 7; r++)
      for (let c = -1; c <= 7; c++)
        set(
          row + r,
          column + c,
          r >= 0 &&
            r <= 6 &&
            c >= 0 &&
            c <= 6 &&
            (r === 0 ||
              r === 6 ||
              c === 0 ||
              c === 6 ||
              (r >= 2 && r <= 4 && c >= 2 && c <= 4)),
        );
  };
  finder(0, 0);
  finder(0, n - 7);
  finder(n - 7, 0);
  const spots = centers[version];
  for (const row of spots)
    for (const column of spots) {
      if (cells[row][column] !== null) continue;
      for (let r = -2; r <= 2; r++)
        for (let c = -2; c <= 2; c++)
          set(row + r, column + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
    }
  for (let i = 8; i < n - 8; i++) {
    if (cells[6][i] === null) cells[6][i] = i % 2 === 0;
    if (cells[i][6] === null) cells[i][6] = i % 2 === 0;
  }
  // Reserve the format areas and place the dark module.
  for (let i = 0; i < 9; i++) {
    if (cells[8][i] === null) cells[8][i] = false;
    if (cells[i][8] === null) cells[i][8] = false;
  }
  for (let i = 0; i < 8; i++) {
    cells[8][n - 1 - i] = false;
    cells[n - 1 - i][8] = false;
  }
  cells[n - 8][8] = true;
  if (version >= 7) {
    const info = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const dark = ((info >> i) & 1) === 1;
      cells[Math.floor(i / 3)][n - 11 + (i % 3)] = dark;
      cells[n - 11 + (i % 3)][Math.floor(i / 3)] = dark;
    }
  }
  return cells;
}

function format(cells, mask) {
  const n = cells.length;
  // Level M is 00.
  const info = bch(mask, 10, 0x537) ^ 0x5412;
  const bit = (i) => ((info >> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    // Around the top-left finder.
    if (i < 6) cells[i][8] = bit(i);
    else if (i < 8) cells[i + 1][8] = bit(i);
    else if (i === 8) cells[8][7] = bit(i);
    else cells[8][14 - i] = bit(i);
    // Split between the other two finders.
    if (i < 8) cells[8][n - 1 - i] = bit(i);
    else cells[n - 15 + i][8] = bit(i);
  }
}

function penalty(cells) {
  const n = cells.length;
  let score = 0;
  let dark = 0;
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) if (cells[r][c]) dark++;
  const line = (get) => {
    for (let a = 0; a < n; a++) {
      let run = 1;
      for (let b = 1; b <= n; b++) {
        if (b < n && get(a, b) === get(a, b - 1)) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
      for (let b = 0; b + 10 < n; b++) {
        const at = (i) => get(a, b + i);
        const core = (i) =>
          at(i) &&
          !at(i + 1) &&
          at(i + 2) &&
          at(i + 3) &&
          at(i + 4) &&
          !at(i + 5) &&
          at(i + 6);
        const blank = (i) => !at(i) && !at(i + 1) && !at(i + 2) && !at(i + 3);
        if ((core(0) && blank(7)) || (blank(0) && core(4))) score += 40;
      }
    }
  };
  line((a, b) => cells[a][b]);
  line((a, b) => cells[b][a]);
  for (let r = 0; r + 1 < n; r++)
    for (let c = 0; c + 1 < n; c++)
      if (
        cells[r][c] === cells[r][c + 1] &&
        cells[r][c] === cells[r + 1][c] &&
        cells[r][c] === cells[r + 1][c + 1]
      )
        score += 3;
  score += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  return score;
}

// text -> square array of booleans (true is a dark module). `mask` is only
// given by tests; otherwise the mask with the lowest penalty is used.
export function qrMatrix(text, mask) {
  const bytes = [...Buffer.from(String(text), "utf8")];
  let version = 1;
  // Mode (4 bits) and length (8 or 16 bits) precede the data.
  while (
    version <= 10 &&
    bytes.length > capacity(version) - (version < 10 ? 2 : 3)
  )
    version++;
  if (version > 10) throw Error("Too long for a QR code");
  const stream = codewords(bytes, version);
  const base = frame(version);
  const n = base.length;
  const build = (pattern) => {
    const cells = base.map((row) => row.slice());
    let index = 0;
    let up = true;
    for (let right = n - 1; right > 0; right -= 2) {
      if (right === 6) right--;
      for (let step = 0; step < n; step++) {
        const r = up ? n - 1 - step : step;
        for (const c of [right, right - 1]) {
          if (base[r][c] !== null) continue;
          const bit =
            index < stream.length * 8
              ? (stream[index >> 3] >> (7 - (index & 7))) & 1
              : 0;
          index++;
          cells[r][c] = (bit === 1) !== masks[pattern](r, c);
        }
      }
      up = !up;
    }
    format(cells, pattern);
    return cells;
  };
  if (mask !== undefined) return build(mask);
  let best;
  for (let pattern = 0; pattern < 8; pattern++) {
    const cells = build(pattern);
    const score = penalty(cells);
    if (!best || score < best.score) best = { cells, score };
  }
  return best.cells;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([head, body, tail]);
}

// A one-bit greyscale PNG with the four-module quiet zone the standard asks
// for. `scale` is the pixel size of one module.
export function qrPng(text, scale = 8) {
  const cells = qrMatrix(text);
  const quiet = 4;
  const side = (cells.length + 2 * quiet) * scale;
  const stride = Math.ceil(side / 8) + 1;
  const raw = Buffer.alloc(stride * side);
  for (let y = 0; y < side; y++) {
    const row = Math.floor(y / scale) - quiet;
    for (let x = 0; x < side; x++) {
      const column = Math.floor(x / scale) - quiet;
      // In a 1-bit greyscale image 1 is white.
      if (!cells[row]?.[column])
        raw[y * stride + 1 + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 1; // bit depth
  header[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
