// Verification for public/js/qr.js (QR Code encoder). No dependencies.
//
// Usage: node scripts/test-qr.mjs          prints PASS/FAIL per check, exit code 1 on any failure
//        FFMPEG_PATH (env or .env) is used, if present, to turn the rendered example into a PNG.
//
//  1. Reed-Solomon and codeword sequences vs. published worked examples:
//       - Thonky QR tutorial (https://www.thonky.com/qr-code-tutorial/): generator polynomials for
//         2/3/10 EC codewords, "HELLO WORLD" 1-M data + EC codewords, "HELLO WORLD" 1-Q data
//         codewords, the 5-Q byte-mode example (2 groups / 4 blocks: per-block EC codewords and
//         the final interleaved 134-codeword sequence)
//       - ISO/IEC 18004 symbol encoding example: "01234567" 1-M data and EC codewords
//  2. Format information (all 32 strings) and version information (7-40) vs. the Thonky tables;
//     block structure, codeword totals, remainder bits, byte capacities and alignment pattern
//     positions vs. the published tables.
//  3. An independent decoder written in this file from the published descriptions (it shares no
//     code with qr.js: own GF(256) arithmetic, own function-pattern map, own zigzag walk, own mask
//     formulas, tables copied from the references) checks every finder/separator/timing/alignment
//     module, both format copies, both version copies, unmasks, de-interleaves, requires all
//     Reed-Solomon syndromes to be zero and parses the bit stream including terminator and padding.
//     Round trips: random ASCII and UTF-8 strings at every ECC level, realistic camera URLs, every
//     version boundary 1-20 x L/M/Q/H, every mask. Mask choice is checked against an independent
//     penalty implementation.
//     Full-matrix comparisons against symbols made by other encoders, to catch mistakes that this
//     decoder could share with the encoder:
//       - Thonky's "HELLO WORLD" 1-Q drawn with each of the 8 masks (data-masking figure) and the
//         penalty values printed under it. Our symbols are identical except for 5 modules that
//         are an erratum in the figure (its last pad codeword is drawn as 0x00 instead of 0xEC;
//         the figure fails its own Reed-Solomon check, ours passes).
//       - four Wikimedia Commons sample symbols (versions 3, 3, 4 and 10; the latter has version
//         information and mixed alphanumeric/byte segments), re-encoded from their data codewords
//         with the same ECC level and mask and compared module by module; the three byte-mode
//         ones are also reproduced by qrMatrix() straight from the decoded text.
//  4. qrSvg output is parsed back into modules, compared and decoded, then rasterised to PNG in the
//     OS temp dir (via a PGM and ffmpeg when available) and the PNG is read back and decoded.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { qrMatrix, qrSvg, _internals as Q } from '../public/js/qr.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
function check(label, ok, detail = '') {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `\n        ${detail}` : ''}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fromBinary = (s) => s.trim().split(/\s+/).map((b) => parseInt(b, 2));
const fromDecimal = (s) => s.split(/[\s,]+/).filter(Boolean).map(Number);
// Runs a group of checks; an unexpected exception is reported as a FAIL instead of a crash.
function section(title, body) {
  console.log(`\n== ${title}`);
  try { body(); } catch (e) { check(`${title}: aborted by an unexpected exception`, false, e.stack); }
}

// =============================================================================================
// Reference data (copied from the published sources named above)

// Thonky "Format and Version String Tables": ECC level, mask, 15-bit format string (MSB first).
const FORMAT_TABLE = `
L 0 111011111000100  L 1 111001011110011  L 2 111110110101010  L 3 111100010011101
L 4 110011000101111  L 5 110001100011000  L 6 110110001000001  L 7 110100101110110
M 0 101010000010010  M 1 101000100100101  M 2 101111001111100  M 3 101101101001011
M 4 100010111111001  M 5 100000011001110  M 6 100111110010111  M 7 100101010100000
Q 0 011010101011111  Q 1 011000001101000  Q 2 011111100110001  Q 3 011101000000110
Q 4 010010010110100  Q 5 010000110000011  Q 6 010111011011010  Q 7 010101111101101
H 0 001011010001001  H 1 001001110111110  H 2 001110011100111  H 3 001100111010000
H 4 000011101100010  H 5 000001001010101  H 6 000110100001100  H 7 000100000111011`
  .trim().split(/\s{2,}|\n/).map((s) => s.trim().split(' ')).map(([ecc, mask, bits]) => ({ ecc, mask: Number(mask), bits }));

// Thonky "Version Information Strings" (18 bits, MSB first).
const VERSION_TABLE = {
  7: '000111110010010100', 8: '001000010110111100', 9: '001001101010011001', 10: '001010010011010011',
  11: '001011101111110110', 12: '001100011101100010', 13: '001101100001000111', 14: '001110011000001101',
  15: '001111100100101000', 16: '010000101101111000', 17: '010001010001011101', 18: '010010101000010111',
  19: '010011010100110010', 20: '010100100110100110', 21: '010101011010000011', 22: '010110100011001001',
  23: '010111011111101100', 24: '011000111011000100', 25: '011001000111100001', 26: '011010111110101011',
  27: '011011000010001110', 28: '011100110000011010', 29: '011101001100111111', 30: '011110110101110101',
  31: '011111001001010000', 32: '100000100111010101', 33: '100001011011110000', 34: '100010100010111010',
  35: '100011011110011111', 36: '100100101100001011', 37: '100101010000101110', 38: '100110101001100100',
  39: '100111010101000001', 40: '101000110001101001',
};

// Thonky "Error Correction Code Words and Block Information", from ISO 18004.
// version-level: total data codewords, EC codewords per block, group 1 blocks x data, group 2 blocks x data
const BLOCK_TABLE = Object.fromEntries(`
1-L 19 7 1x19 0x0     1-M 16 10 1x16 0x0    1-Q 13 13 1x13 0x0     1-H 9 17 1x9 0x0
2-L 34 10 1x34 0x0    2-M 28 16 1x28 0x0    2-Q 22 22 1x22 0x0     2-H 16 28 1x16 0x0
3-L 55 15 1x55 0x0    3-M 44 26 1x44 0x0    3-Q 34 18 2x17 0x0     3-H 26 22 2x13 0x0
4-L 80 20 1x80 0x0    4-M 64 18 2x32 0x0    4-Q 48 26 2x24 0x0     4-H 36 16 4x9 0x0
5-L 108 26 1x108 0x0  5-M 86 24 2x43 0x0    5-Q 62 18 2x15 2x16    5-H 46 22 2x11 2x12
6-L 136 18 2x68 0x0   6-M 108 16 4x27 0x0   6-Q 76 24 4x19 0x0     6-H 60 28 4x15 0x0
7-L 156 20 2x78 0x0   7-M 124 18 4x31 0x0   7-Q 88 18 2x14 4x15    7-H 66 26 4x13 1x14
8-L 194 24 2x97 0x0   8-M 154 22 2x38 2x39  8-Q 110 22 4x18 2x19   8-H 86 26 4x14 2x15
9-L 232 30 2x116 0x0  9-M 182 22 3x36 2x37  9-Q 132 20 4x16 4x17   9-H 100 24 4x12 4x13
10-L 274 18 2x68 2x69 10-M 216 26 4x43 1x44 10-Q 154 24 6x19 2x20  10-H 122 28 6x15 2x16
11-L 324 20 4x81 0x0  11-M 254 30 1x50 4x51 11-Q 180 28 4x22 4x23  11-H 140 24 3x12 8x13
12-L 370 24 2x92 2x93 12-M 290 22 6x36 2x37 12-Q 206 26 4x20 6x21  12-H 158 28 7x14 4x15
13-L 428 26 4x107 0x0 13-M 334 22 8x37 1x38 13-Q 244 24 8x20 4x21  13-H 180 22 12x11 4x12
14-L 461 30 3x115 1x116 14-M 365 24 4x40 5x41 14-Q 261 20 11x16 5x17 14-H 197 24 11x12 5x13
15-L 523 22 5x87 1x88 15-M 415 24 5x41 5x42 15-Q 295 30 5x24 7x25  15-H 223 24 11x12 7x13
16-L 589 24 5x98 1x99 16-M 453 28 7x45 3x46 16-Q 325 24 15x19 2x20 16-H 253 30 3x15 13x16
17-L 647 28 1x107 5x108 17-M 507 28 10x46 1x47 17-Q 367 28 1x22 15x23 17-H 283 28 2x14 17x15
18-L 721 30 5x120 1x121 18-M 563 26 9x43 4x44 18-Q 397 28 17x22 1x23 18-H 313 28 2x14 19x15
19-L 795 28 3x113 4x114 19-M 627 26 3x44 11x45 19-Q 445 26 17x21 4x22 19-H 341 26 9x13 16x14
20-L 861 28 3x107 5x108 20-M 669 26 3x41 13x42 20-Q 485 30 15x24 5x25 20-H 385 28 15x15 10x16`
  .trim().split(/\s+/).reduce((acc, tok, i) => { (i % 5 === 0 ? acc.push([tok]) : acc[acc.length - 1].push(tok)); return acc; }, [])
  .map(([key, data, ec, g1, g2]) => {
    const blocks = [];
    for (const g of [g1, g2]) { const [n, len] = g.split('x').map(Number); for (let i = 0; i < n; i++) blocks.push(len); }
    return [key, { data: Number(data), ec: Number(ec), blocks }];
  }));

// Thonky "Character Capacities": byte-mode capacity per version (index 0 = version 1), L M Q H.
const BYTE_CAPACITY = {
  L: [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858],
  M: [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666],
  Q: [11, 20, 32, 46, 60, 74, 86, 108, 130, 151, 177, 203, 241, 258, 292, 322, 364, 394, 442, 482],
  H: [7, 14, 24, 34, 44, 58, 64, 84, 98, 119, 137, 155, 177, 194, 220, 250, 280, 310, 338, 382],
};

// Thonky "Alignment Pattern Locations".
const ALIGNMENT_TABLE = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42],
  9: [6, 26, 46], 10: [6, 28, 50], 11: [6, 30, 54], 12: [6, 32, 58], 13: [6, 34, 62], 14: [6, 26, 46, 66],
  15: [6, 26, 48, 70], 16: [6, 26, 50, 74], 17: [6, 30, 54, 78], 18: [6, 30, 56, 82], 19: [6, 30, 58, 86],
  20: [6, 34, 62, 90],
};

// Thonky "Structure Final Message": remainder bits per version.
const REMAINDER_BITS = (v) => (v >= 2 && v <= 6 ? 7 : v >= 14 && v <= 20 ? 3 : 0);

// =============================================================================================
// Independent helpers (deliberately not using anything from qr.js)

// GF(256) multiply by shift-and-add, reduction polynomial 0x11d.
function gmul(a, b) {
  let p = 0;
  while (b) {
    if (b & 1) p ^= a;
    a <<= 1;
    if (a & 0x100) a ^= 0x11d;
    b >>= 1;
  }
  return p;
}
const ALPHA = [1];
for (let i = 1; i < 255; i++) ALPHA.push(gmul(ALPHA[i - 1], 2));
const LOG = new Map(ALPHA.map((v, i) => [v, i]));

// Syndromes of a received block (first codeword = highest power): all zero iff it is a codeword
// of the RS code whose generator has roots alpha^0 .. alpha^(ec-1).
function syndromes(block, ec) {
  const out = [];
  for (let j = 0; j < ec; j++) {
    let s = 0;
    for (const c of block) s = gmul(s, ALPHA[j]) ^ c;
    out.push(s);
  }
  return out;
}

// Mode-independent bit writer + padding as described in Thonky "Data Encoding" / ISO 18004.
function finishBits(bits, dataCodewords) {
  const capacity = dataCodewords * 8;
  for (let i = 0; i < 4 && bits.length < capacity; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let i = 0; out.length < dataCodewords; i++) out.push(i % 2 ? 0x11 : 0xec);
  return out;
}
const pushBits = (bits, value, n) => { for (const ch of value.toString(2).padStart(n, '0')) bits.push(Number(ch)); };
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
function alphanumericCodewords(text, dataCodewords) { // versions 1-9 only (9-bit count)
  const bits = [];
  pushBits(bits, 0b0010, 4);
  pushBits(bits, text.length, 9);
  for (let i = 0; i < text.length; i += 2) {
    if (i + 1 < text.length) pushBits(bits, ALNUM.indexOf(text[i]) * 45 + ALNUM.indexOf(text[i + 1]), 11);
    else pushBits(bits, ALNUM.indexOf(text[i]), 6);
  }
  return finishBits(bits, dataCodewords);
}
function numericCodewords(digits, dataCodewords) { // versions 1-9 only (10-bit count)
  const bits = [];
  pushBits(bits, 0b0001, 4);
  pushBits(bits, digits.length, 10);
  for (let i = 0; i < digits.length; i += 3) {
    const group = digits.slice(i, i + 3);
    pushBits(bits, Number(group), [0, 4, 7, 10][group.length]);
  }
  return finishBits(bits, dataCodewords);
}

// ---------------------------------------------------------------------------------------------
// Independent decoder

const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
const ALIGN = ['11111', '10001', '10101', '10001', '11111'];
const ECC_OF_INDICATOR = { '01': 'L', '00': 'M', '11': 'Q', '10': 'H' };

// Thonky "Mask Patterns" (row, column).
function maskBit(mask, row, column) {
  switch (mask) {
    case 0: return (row + column) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return column % 3 === 0;
    case 3: return (row + column) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0;
    case 5: return ((row * column) % 2) + ((row * column) % 3) === 0;
    case 6: return (((row * column) % 2) + ((row * column) % 3)) % 2 === 0;
    case 7: return (((row + column) % 2) + ((row * column) % 3)) % 2 === 0;
    default: throw new Error('bad mask');
  }
}

// Alignment centres in use: every table combination whose 5x5 square does not touch a finder
// pattern, its separator or the format area (the 9x9 / 9x8 / 8x9 corner regions).
function alignmentCentres(version) {
  const size = 17 + 4 * version;
  const p = ALIGNMENT_TABLE[version];
  const out = [];
  for (const r of p) {
    for (const c of p) {
      const hitsTopLeft = r - 2 <= 8 && c - 2 <= 8;
      const hitsTopRight = r - 2 <= 8 && c + 2 >= size - 8;
      const hitsBottomLeft = r + 2 >= size - 8 && c - 2 <= 8;
      if (!hitsTopLeft && !hitsTopRight && !hitsBottomLeft) out.push([r, c]);
    }
  }
  return out;
}

// Predicate "not a data module" built from region descriptions rather than drawing.
function reservedPredicate(version) {
  const size = 17 + 4 * version;
  const centres = alignmentCentres(version);
  return (r, c) => {
    if (r <= 8 && c <= 8) return true; // top-left finder + separator + format
    if (r <= 8 && c >= size - 8) return true; // top-right finder + separator + format
    if (r >= size - 8 && c <= 8) return true; // bottom-left finder + separator + format + dark module
    if (r === 6 || c === 6) return true; // timing patterns
    if (version >= 7 && r <= 5 && c >= size - 11 && c <= size - 9) return true; // version info (top-right)
    if (version >= 7 && c <= 5 && r >= size - 11 && r <= size - 9) return true; // version info (bottom-left)
    return centres.some(([ar, ac]) => Math.abs(r - ar) <= 2 && Math.abs(c - ac) <= 2);
  };
}

// Data module order: drop column 6 to get an even number of "virtual" columns, then walk
// virtual column pairs from the right, alternating up/down, right module before left module.
function dataModuleOrder(version) {
  const size = 17 + 4 * version;
  const reserved = reservedPredicate(version);
  const real = (v) => (v >= 6 ? v + 1 : v);
  const order = [];
  let up = true;
  for (let pair = (size - 1) / 2 - 1; pair >= 0; pair--) {
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const v of [2 * pair + 1, 2 * pair]) {
        const c = real(v);
        if (!reserved(r, c)) order.push([r, c]);
      }
    }
    up = !up;
  }
  return order;
}

// Format bit k (0 = most significant) positions per the Thonky "format-layout" figure.
function formatCoordinates(size) {
  const a = [];
  const b = [];
  for (let k = 0; k < 15; k++) {
    a.push(k <= 5 ? [8, k] : k === 6 ? [8, 7] : k === 7 ? [8, 8] : k === 8 ? [7, 8] : [14 - k, 8]);
    b.push(k <= 6 ? [size - 1 - k, 8] : [8, size - 8 + (k - 7)]);
  }
  return [a, b];
}

class DecodeError extends Error {}

function decodeSymbol(m, { strict = true } = {}) {
  const size = m.length;
  const fail = (msg) => { throw new DecodeError(msg); };
  if (!m.every((row) => row.length === size)) fail('matrix is not square');
  if ((size - 17) % 4 !== 0 || size < 21 || size > 97) fail(`bad size ${size}`);
  const version = (size - 17) / 4;
  const at = (r, c) => (m[r][c] ? 1 : 0);

  // Function patterns
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
      if (at(top + r, left + c) !== Number(FINDER[r][c])) fail(`finder at ${top},${left} wrong at +${r},+${c}`);
    }
  }
  for (let i = 0; i < 8; i++) { // separators
    for (const [r, c] of [[7, i], [i, 7], [7, size - 1 - i], [i, size - 8], [size - 8, i], [size - 1 - i, 7]]) {
      if (at(r, c) !== 0) fail(`separator module ${r},${c} is dark`);
    }
  }
  for (let i = 8; i <= size - 9; i++) {
    if (at(6, i) !== (i % 2 === 0 ? 1 : 0)) fail(`horizontal timing wrong at column ${i}`);
    if (at(i, 6) !== (i % 2 === 0 ? 1 : 0)) fail(`vertical timing wrong at row ${i}`);
  }
  for (const [ar, ac] of alignmentCentres(version)) {
    for (let r = 0; r < 5; r++) for (let c = 0; c < 5; c++) {
      if (at(ar - 2 + r, ac - 2 + c) !== Number(ALIGN[r][c])) fail(`alignment pattern at ${ar},${ac} wrong`);
    }
  }
  if (at(4 * version + 9, 8) !== 1) fail('dark module missing');

  // Format information: both copies, must be an exact table entry.
  const [fa, fb] = formatCoordinates(size).map((coords) => coords.map(([r, c]) => at(r, c)).join(''));
  if (fa !== fb) fail(`format copies differ: ${fa} / ${fb}`);
  const fmt = FORMAT_TABLE.find((f) => f.bits === fa);
  if (!fmt) fail(`format bits ${fa} not in table`);
  // Cross-check the table entry by unmasking: first 2 bits = EC indicator, next 3 = mask.
  const unmasked = (parseInt(fa, 2) ^ 0b101010000010010).toString(2).padStart(15, '0');
  if (ECC_OF_INDICATOR[unmasked.slice(0, 2)] !== fmt.ecc || parseInt(unmasked.slice(2, 5), 2) !== fmt.mask) fail('format table inconsistent');
  const { ecc, mask } = fmt;

  // Version information (bit i, i = 0 least significant: bottom-left block row size-11 + i%3,
  // column floor(i/3); top-right block transposed).
  if (version >= 7) {
    let bl = '';
    let tr = '';
    for (let i = 17; i >= 0; i--) {
      bl += at(size - 11 + (i % 3), Math.floor(i / 3));
      tr += at(Math.floor(i / 3), size - 11 + (i % 3));
    }
    if (bl !== VERSION_TABLE[version]) fail(`bottom-left version info ${bl} != table ${VERSION_TABLE[version]}`);
    if (tr !== VERSION_TABLE[version]) fail(`top-right version info ${tr} != table ${VERSION_TABLE[version]}`);
  }

  // Read and unmask the data modules.
  const bits = dataModuleOrder(version).map(([r, c]) => at(r, c) ^ (maskBit(mask, r, c) ? 1 : 0));
  const layout = BLOCK_TABLE[`${version}-${ecc}`];
  const total = layout.data + layout.ec * layout.blocks.length;
  if (bits.length !== total * 8 + REMAINDER_BITS(version)) fail(`data module count ${bits.length} != ${total * 8} + ${REMAINDER_BITS(version)}`);
  if (strict && bits.slice(total * 8).some((b) => b)) fail('remainder bits are not zero');
  const codewords = [];
  for (let i = 0; i < total; i++) codewords.push(parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2));

  // De-interleave: data codewords column by column over the blocks, then EC codewords.
  const blocks = layout.blocks.map((len) => ({ len, data: [], ec: [] }));
  let k = 0;
  for (let i = 0; i < Math.max(...layout.blocks); i++) for (const b of blocks) if (i < b.len) b.data.push(codewords[k++]);
  for (let i = 0; i < layout.ec; i++) for (const b of blocks) b.ec.push(codewords[k++]);
  blocks.forEach((b, i) => {
    const s = syndromes([...b.data, ...b.ec], layout.ec);
    if (s.some((x) => x !== 0)) fail(`block ${i + 1}: non-zero RS syndromes`);
  });
  const dataCodewords = blocks.flatMap((b) => b.data);

  // Bit stream: segments, terminator, padding.
  const stream = dataCodewords.flatMap((cw) => cw.toString(2).padStart(8, '0').split('').map(Number));
  let pos = 0;
  const read = (n) => {
    if (pos + n > stream.length) fail('bit stream overrun');
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + stream[pos++];
    return v;
  };
  const sizeClass = version <= 9 ? 0 : version <= 26 ? 1 : 2;
  const segments = [];
  const bytes = [];
  for (;;) {
    if (stream.length - pos < 4) { // terminator may be truncated when the symbol is full
      if (stream.slice(pos).some((b) => b)) fail('non-zero truncated terminator');
      pos = stream.length;
      break;
    }
    const mode = read(4);
    if (mode === 0) break;
    if (mode === 0b0100) {
      const n = read([8, 16, 16][sizeClass]);
      const seg = [];
      for (let i = 0; i < n; i++) seg.push(read(8));
      bytes.push(...seg);
      segments.push({ mode: 'byte', bytes: seg });
    } else if (mode === 0b0010) {
      const n = read([9, 11, 13][sizeClass]);
      let s = '';
      for (let i = 0; i + 1 < n; i += 2) { const v = read(11); s += ALNUM[Math.floor(v / 45)] + ALNUM[v % 45]; }
      if (n % 2) s += ALNUM[read(6)];
      segments.push({ mode: 'alphanumeric', text: s });
      bytes.push(...Buffer.from(s, 'latin1'));
    } else if (mode === 0b0001) {
      const n = read([10, 12, 14][sizeClass]);
      let s = '';
      for (let i = 0; i < n; i += 3) {
        const d = Math.min(3, n - i);
        s += String(read([0, 4, 7, 10][d])).padStart(d, '0');
      }
      segments.push({ mode: 'numeric', text: s });
      bytes.push(...Buffer.from(s, 'latin1'));
    } else fail(`unsupported mode ${mode.toString(2).padStart(4, '0')}`);
  }
  // Zero bits to the byte boundary, then pad codewords 0xEC, 0x11, 0xEC, ...
  let paddingOk = true;
  while (pos % 8) if (stream[pos++]) paddingOk = false;
  for (let i = pos / 8, j = 0; i < dataCodewords.length; i++, j++) if (dataCodewords[i] !== (j % 2 ? 0x11 : 0xec)) paddingOk = false;
  if (strict && !paddingOk) fail('bad padding');
  let text = null;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes)); } catch { if (strict) fail('invalid UTF-8'); }
  return { version, ecc, mask, codewords, dataCodewords, segments, bytes, text, paddingOk };
}
// Same, but returns { error } instead of throwing (for use inside check()).
function safeDecode(m, opts) {
  try { return decodeSymbol(m, opts); } catch (e) { return { error: e.message }; }
}

// Penalty score, written from Thonky's "Data Masking" description: rule 3 counts each occurrence
// of 10111010000 or 00001011101 inside a row/column; rule 4 per the 5%-step rule.
function referencePenalty(m) {
  const n = m.length;
  const rows = m.map((row) => row.map((v) => (v ? '1' : '0')).join(''));
  const cols = m.map((_, c) => m.map((row) => (row[c] ? '1' : '0')).join(''));
  let p1 = 0;
  let p2 = 0;
  let p3 = 0;
  for (const line of [...rows, ...cols]) {
    for (const run of line.match(/0+|1+/g)) if (run.length >= 5) p1 += 3 + (run.length - 5);
    for (let i = 0; i + 11 <= line.length; i++) {
      const w = line.slice(i, i + 11);
      if (w === '10111010000' || w === '00001011101') p3 += 40;
    }
  }
  for (let r = 0; r + 1 < n; r++) for (let c = 0; c + 1 < n; c++) {
    const s = rows[r][c] + rows[r][c + 1] + rows[r + 1][c] + rows[r + 1][c + 1];
    if (s === '0000' || s === '1111') p2 += 3;
  }
  const dark = rows.join('').split('').filter((ch) => ch === '1').length;
  const total = n * n;
  let k = 0; // full 5% steps away from 50%
  while (Math.abs(20 * dark - 10 * total) > (k + 1) * total) k++;
  const p4 = 10 * k;
  return { p1, p2, p3, p4, total: p1 + p2 + p3 + p4, dark };
}

const hexToMatrix = (rows) => rows.map((h) => BigInt(`0x${h}`).toString(2).padStart(rows.length, '0').split('').map((b) => b === '1'));
const diffCount = (a, b) => a.reduce((n, row, r) => n + row.filter((v, c) => v !== b[r][c]).length, 0);

// Deterministic PRNG (mulberry32) so failures are reproducible.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// =============================================================================================
section('1. Reed-Solomon and codeword sequences vs. published examples', () => {
  const logs = (poly) => poly.map((c) => LOG.get(c));
  check('generator polynomial, 2 EC codewords = a0 x2 + a25 x + a1 (Thonky)', same(logs(Q.rsGenerator(2)), [0, 25, 1]));
  check('generator polynomial, 3 EC codewords = a0, a198, a199, a3 (Thonky)', same(logs(Q.rsGenerator(3)), [0, 198, 199, 3]));
  check('generator polynomial, 10 EC codewords (Thonky 1-M)', same(logs(Q.rsGenerator(10)), [0, 251, 67, 46, 61, 118, 70, 64, 94, 32, 45]));
  // The table-based field multiply in qr.js vs. shift-and-add here, all 65536 pairs.
  let gfOk = true;
  for (let a = 0; a < 256 && gfOk; a++) for (let b = 0; b < 256; b++) if (Q.gfMul(a, b) !== gmul(a, b)) { gfOk = false; break; }
  check('GF(256) multiplication table matches shift-and-add for all 65536 pairs', gfOk);

  // Thonky "HELLO WORLD" 1-M.
  const hw1m = fromBinary('00100000 01011011 00001011 01111000 11010001 01110010 11011100 01001101 01000011 01000000 11101100 00010001 11101100 00010001 11101100 00010001');
  const hw1mEc = fromDecimal('196 35 39 119 235 215 231 226 93 23');
  check('HELLO WORLD 1-M data codewords (test alphanumeric encoder vs Thonky)', same(alphanumericCodewords('HELLO WORLD', 16), hw1m));
  check('HELLO WORLD 1-M EC codewords = 196 35 39 119 235 215 231 226 93 23 (Thonky)', same(Q.rsRemainder(hw1m, 10), hw1mEc), Q.rsRemainder(hw1m, 10).join(' '));
  check('HELLO WORLD 1-M final sequence = data + EC', same(Q.interleaveWithEc(hw1m, 1, 'M'), [...hw1m, ...hw1mEc]));

  // Thonky "HELLO WORLD" 1-Q data codewords (used for the full-matrix check in section 3).
  const hw1q = fromBinary('00100000 01011011 00001011 01111000 11010001 01110010 11011100 01001101 01000011 01000000 11101100 00010001 11101100');
  check('HELLO WORLD 1-Q data codewords (test alphanumeric encoder vs Thonky)', same(alphanumericCodewords('HELLO WORLD', 13), hw1q));

  // ISO/IEC 18004 symbol encoding example: "01234567", 1-M.
  const iso = fromBinary('00010000 00100000 00001100 01010110 01100001 10000000 11101100 00010001 11101100 00010001 11101100 00010001 11101100 00010001 11101100 00010001');
  check('ISO 18004 example "01234567" 1-M data codewords (test numeric encoder)', same(numericCodewords('01234567', 16), iso));
  check('ISO 18004 example "01234567" 1-M EC = A5 24 D4 C1 ED 36 C7 87 2C 55', same(Q.rsRemainder(iso, 10), [0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]),
    Q.rsRemainder(iso, 10).map((x) => x.toString(16)).join(' '));

  // Thonky "Structure Final Message": 5-Q, byte mode, group 1 = 2 x 15, group 2 = 2 x 16, 18 EC each.
  const blocks5q = [
    '67,85,70,134,87,38,85,194,119,50,6,18,6,103,38',
    '246,246,66,7,118,134,242,7,38,86,22,198,199,146,6',
    '182,230,247,119,50,7,118,134,87,38,82,6,134,151,50,7',
    '70,247,118,86,194,6,151,50,224,236,17,236,17,236,17,236',
  ].map(fromDecimal);
  const ec5q = [
    '213 199 11 45 115 247 241 223 229 248 154 117 154 111 86 161 111 39',
    '87 204 96 60 202 182 124 157 200 134 27 129 209 17 163 163 120 133',
    '148 116 177 212 76 133 75 242 238 76 195 230 189 10 108 240 192 141',
    '140 100 250 247 108 131 37 104 253 113 111 235 197 83 6 205 89 74',
  ].map(fromDecimal);
  const final5q = fromDecimal(`67, 246, 182, 70, 85, 246, 230, 247, 70, 66, 247, 118, 134, 7, 119, 86, 87, 118, 50, 194,
    38, 134, 7, 6, 85, 242, 118, 151, 194, 7, 134, 50, 119, 38, 87, 224, 50, 86, 38, 236,
    6, 22, 82, 17, 18, 198, 6, 236, 6, 199, 134, 17, 103, 146, 151, 236, 38, 6, 50, 17, 7, 236,
    213, 87, 148, 140, 199, 204, 116, 100, 11, 96, 177, 250, 45, 60, 212, 247, 115, 202, 76, 108,
    247, 182, 133, 131, 241, 124, 75, 37, 223, 157, 242, 104, 229, 200, 238, 253, 248, 134, 76, 113,
    154, 27, 195, 111, 117, 129, 230, 235, 154, 209, 189, 197, 111, 17, 10, 83, 86, 163, 108, 6,
    161, 163, 240, 205, 111, 120, 192, 89, 39, 133, 141, 74`);
  ec5q.forEach((ec, i) => check(`5-Q block ${i + 1} EC codewords (Thonky)`, same(Q.rsRemainder(blocks5q[i], 18), ec)));
  // Recover the message from the published data codewords, then encode it ourselves.
  const data5q = blocks5q.flat();
  const bits5q = data5q.map((b) => b.toString(2).padStart(8, '0')).join('');
  const len5q = parseInt(bits5q.slice(4, 12), 2);
  const msg5q = Uint8Array.from({ length: len5q }, (_, i) => parseInt(bits5q.slice(12 + 8 * i, 20 + 8 * i), 2));
  check(`5-Q example is a byte-mode segment of ${len5q} bytes`, bits5q.slice(0, 4) === '0100');
  check('5-Q byte-mode data codewords (encodeByteData vs Thonky)', same(Q.encodeByteData(msg5q, 5, 'Q'), data5q));
  check('5-Q final interleaved data + EC sequence, 134 codewords (Thonky)', same(Q.interleaveWithEc(data5q, 5, 'Q'), final5q));
  const text5q = new TextDecoder().decode(msg5q);
  const sym5q = qrMatrix(text5q, { ecc: 'Q' });
  check(`qrMatrix picks version 5 for the 5-Q message ("${text5q.slice(0, 24)}...")`, sym5q.version === 5, `got ${sym5q.version}`);
  const dec5q = safeDecode(sym5q.modules);
  check('5-Q symbol codewords as read by the decoder = Thonky sequence', same(dec5q.codewords, final5q), dec5q.error);
});

// =============================================================================================
section('2. Format / version information and tables', () => {
  let bad = FORMAT_TABLE.filter(({ ecc, mask, bits }) => Q.formatBits(ecc, mask).toString(2).padStart(15, '0') !== bits);
  check('format information: all 32 (ECC, mask) strings match the Thonky table', FORMAT_TABLE.length === 32 && bad.length === 0, JSON.stringify(bad));
  bad = Object.entries(VERSION_TABLE).filter(([v, bits]) => Q.versionBits(Number(v)).toString(2).padStart(18, '0') !== bits);
  check('version information: versions 7-40 match the Thonky table', bad.length === 0, JSON.stringify(bad));

  const problems = [];
  for (let v = 1; v <= 20; v++) {
    for (const ecc of ['L', 'M', 'Q', 'H']) {
      const ref = BLOCK_TABLE[`${v}-${ecc}`];
      const got = Q.blockLayout(v, ecc);
      if (ref.data !== ref.blocks.reduce((a, b) => a + b, 0)) problems.push(`${v}-${ecc}: reference table inconsistent`);
      if (got.dataCodewords !== ref.data || got.ecPerBlock !== ref.ec || !same(got.dataLengths, ref.blocks)) {
        problems.push(`${v}-${ecc}: got ${JSON.stringify(got)} want ${JSON.stringify(ref)}`);
      }
      if (Q.byteCapacity(v, ecc) !== BYTE_CAPACITY[ecc][v - 1]) problems.push(`${v}-${ecc}: byte capacity ${Q.byteCapacity(v, ecc)} != ${BYTE_CAPACITY[ecc][v - 1]}`);
      const totalRef = ref.data + ref.ec * ref.blocks.length;
      if (got.total !== totalRef) problems.push(`${v}-${ecc}: total codewords ${got.total} != ${totalRef}`);
    }
    const t = BLOCK_TABLE[`${v}-L`];
    const total = t.data + t.ec * t.blocks.length;
    if (Q.template(v).dataModules !== total * 8 + REMAINDER_BITS(v)) problems.push(`v${v}: ${Q.template(v).dataModules} data modules != ${total} * 8 + ${REMAINDER_BITS(v)}`);
    if (dataModuleOrder(v).length !== total * 8 + REMAINDER_BITS(v)) problems.push(`v${v}: test decoder map disagrees with the tables`);
    if (!same(Q.ALIGNMENT_POSITIONS[v - 1], ALIGNMENT_TABLE[v])) problems.push(`v${v}: alignment positions`);
    // The encoder's function-module map must equal the decoder's independently built one.
    const tpl = Q.template(v);
    const reserved = reservedPredicate(v);
    for (let r = 0; r < tpl.size; r++) for (let c = 0; c < tpl.size; c++) {
      if (tpl.isFunction[r][c] !== reserved(r, c)) { problems.push(`v${v}: function map differs at ${r},${c}`); r = c = tpl.size; }
    }
  }
  check('block structure, totals, remainder bits, byte capacities, alignment positions, function-module maps (v1-20 x L/M/Q/H)', problems.length === 0, problems.slice(0, 5).join('\n        '));
});

// =============================================================================================
section('3. Independent decoder: round trips and full-matrix references', () => {
  // ---- Thonky "HELLO WORLD" 1-Q with each of the 8 masks: the masked symbols of the "Data
  // Masking" figure (qr-masks.png, sampled; rows as hex, MSB = leftmost module) and the penalty
  // values printed under them ([rule 1, rule 2, rule 3]; the figure's rule 4 uses a different,
  // older formula, 2 * floor(|dark% - 50|), so it is not compared).
  const THONKY_FIGURE = [
    ['1fd87f', '105241', '17535d', '17505d', '17545d', '104441', '1fd57f', '1000', 'd615f', '81e11', '6ec58', 'da6ae', '115775', '1a45', '1fd42c', '104b68', '17547f', '174aa2', '1751e9', '10568b', '1fc1e1'],
    ['1fc27f', '104841', '17495d', '175a5d', '174e5d', '105e41', '1fd57f', '1a00', 'c4b68', '2b4bb', 'c46f2', '70c04', '1bfddf', '10ef', '1fce86', '1041c2', '174ed5', '174008', '175b43', '105c21', '1fcb4b'],
    ['1fd47f', '104141', '174f5d', '17435d', '17585d', '105741', '1fd57f', '300', 'fed31', '10bd9f', '1f029', '150520', '164b04', '19cb', '1fd85d', '1058e6', '17580e', '17592c', '175d98', '105505', '1fcd90'],
    ['1fc47f', '105a41', '17525d', '17435d', '17435d', '104a41', '1fd57f', '800', 'ec006', '10bd9f', '176b44', 'e2896', '164b04', '12a6', '1fc5eb', '1058e6', '174363', '17549a', '175d98', '105e68', '1fc026'],
    ['1fcc7f', '104941', '17585d', '17445d', '17505d', '105f41', '1fd57f', '400', '955b4', '1e857c', '107735', '4823c', '1873e7', '1128', '1fcf41', '104ffa', '1750ed', '1741cf', '174a84', '105219', '1fc573'],
    ['1fd27f', '105941', '174f5d', '174f5d', '17485d', '104f41', '1fd57f', 'b00', '87d83', '17a1ee', '1f029', '170d00', '1bfddf', '11eb', '1fd85d', '104497', '17480e', '17410c', '174b43', '105d25', '1fcd90'],
    ['1fc27f', '105941', '174b5d', '175f5d', '175a5d', '104941', '1fd57f', '1b00', 'bd9da', '17a1ee', '56260', '168b18', '1bfddf', '1128', '1fcccf', '105497', '175a47', '175714', '174b43', '105de6', '1fc902'],
    ['1fd87f', '104641', '17515d', '17505d', '17405d', '105641', '1fd57f', '1400', 'af3ed', '81e11', 'fc8ca', '934e7', '115775', '1ed7', '1fd665', '105b68', '1740ed', '1758eb', '1741e9', '105219', '1fc3a8'],
  ].map(hexToMatrix);
  const THONKY_PENALTIES = [[180, 90, 80], [172, 129, 120], [206, 141, 160], [180, 141, 120],
    [195, 138, 200], [189, 156, 200], [171, 102, 80], [197, 123, 200]];
  // The figure has an erratum: data codeword 12 (the final pad codeword, 11101100 per Thonky's
  // own "Data Encoding" page) is drawn as 00000000, while its EC codewords were computed with
  // 11101100. So our symbol must differ from the figure in exactly the modules carrying the five
  // 1-bits of codeword 12 and nowhere else (format information for each mask included).
  const order = dataModuleOrder(1);
  const expectedDiff = [0, 1, 2, 4, 5].map((bit) => order[12 * 8 + bit].join(',')).sort();
  const hw1q = alphanumericCodewords('HELLO WORLD', 13);
  const penaltyErrors = [];
  const diffErrors = [];
  let encoderPenaltyAgrees = true;
  for (let mask = 0; mask < 8; mask++) {
    const fig = THONKY_FIGURE[mask];
    const p = referencePenalty(fig);
    const e = Q.penaltyScore(fig);
    if (!same([p.p1, p.p2, p.p3], THONKY_PENALTIES[mask])) penaltyErrors.push(`mask ${mask}: reference impl ${[p.p1, p.p2, p.p3]} want ${THONKY_PENALTIES[mask]}`);
    if (!same([e.rule1, e.rule2, e.rule3], THONKY_PENALTIES[mask])) penaltyErrors.push(`mask ${mask}: penaltyScore ${[e.rule1, e.rule2, e.rule3]} want ${THONKY_PENALTIES[mask]}`);
    const ours = Q.buildSymbol(hw1q, 1, 'Q', mask).modules;
    const op = referencePenalty(ours);
    const oe = Q.penaltyScore(ours);
    if (!same([oe.rule1, oe.rule2, oe.rule3, oe.rule4], [op.p1, op.p2, op.p3, op.p4])) encoderPenaltyAgrees = false;
    const diff = [];
    for (let r = 0; r < 21; r++) for (let c = 0; c < 21; c++) if (ours[r][c] !== fig[r][c]) diff.push(`${r},${c}`);
    if (!same(diff.sort(), expectedDiff)) diffErrors.push(`mask ${mask}: differs at ${diff.join(' ')}`);
  }
  check('Thonky figure: penaltyScore() and the reference penalty reproduce the published rule 1-3 values for all 8 masks', penaltyErrors.length === 0, penaltyErrors.join('\n        '));
  check(`HELLO WORLD 1-Q, all 8 masks: identical to Thonky's figure except the figure's erratum (codeword 12 bits at ${expectedDiff.join(' ')})`, diffErrors.length === 0, diffErrors.join('\n        '));
  let figureRejected = false;
  try { decodeSymbol(THONKY_FIGURE[0], { strict: false }); } catch (e) { figureRejected = /syndromes/.test(e.message); }
  check('the figure itself fails the RS check (confirms the erratum is in the figure)', figureRejected);
  check('encoder penaltyScore() equals the reference penalty implementation on our 8 symbols', encoderPenaltyAgrees);
  // Rule 4 at the 5% boundaries (20x20 = 400 modules): 45%..55% inclusive scores 0, then 10 per
  // started 5% step (ISO 18004 rates the deviation from 50% in steps of 5%).
  const rule4Cases = [[0, 90], [159, 20], [160, 10], [179, 10], [180, 0], [200, 0], [220, 0], [221, 10], [240, 10], [241, 20], [400, 90]];
  const rule4Errors = rule4Cases.filter(([dark, want]) => {
    const m = Array.from({ length: 20 }, (_, r) => Array.from({ length: 20 }, (_, c) => r * 20 + c < dark));
    return Q.penaltyScore(m).rule4 !== want || referencePenalty(m).p4 !== want;
  });
  check('penalty rule 4 at the exact 5% boundaries', rule4Errors.length === 0, JSON.stringify(rule4Errors));
  const dec = safeDecode(Q.buildSymbol(hw1q, 1, 'Q').modules);
  check('our HELLO WORLD 1-Q decodes as alphanumeric "HELLO WORLD"', !dec.error && dec.segments.length === 1 && dec.segments[0].text === 'HELLO WORLD' && dec.ecc === 'Q', dec.error);

  // ---- Symbols from other encoders (Wikimedia Commons, public domain), sampled from the
  // 960px PNG renderings; rows as hex, most significant bit = leftmost module.
  const REFERENCES = [
    { name: 'Commons File:Qr-3.svg (version 3)', rows: ['1fc04b7f', '10569141', '17527b5d', '1754555d', '175ef25d', '105b4c41', '1fd5557f', 'a3800', '4fcfbbe', '2355931', '4cdd921', 'd3f33f9', '1f6bd969', '1a3dde68', '1ff196d5', '1638e298', '1afa86f3', 'c03208e', '1fc42a11', '28d46a', '1b7343fb', '118311', '1fd6e55b', '105a5919', '17487bf3', '174b841a', '175d5f9f', '104cb8f8', '1fc130b9'] },
    { name: 'Commons File:QR_code_for_mobile_English_Wikipedia.svg (version 3)', rows: ['1fca337f', '104ca541', '17449b5d', '1750e85d', '1742d45d', '10595c41', '1fd5557f', '19eb00', 'c4cd968', 'd9d496b', '25c1125', '103423f8', '1fdc11ea', '1bac5649', '408f2d', '39ac7d8', '184afd63', '52794c9', '1fdbd21d', '4af77ca', '1df593fa', '18791b', '1fc7e15d', '104cab1a', '174ecbf2', '1748cab6', '1751edb7', '10594508', '1fcf31b9'] },
    { name: 'Commons File:Qr-4.svg (version 4)', rows: ['1fc2f247f', '104178c41', '1757d1a5d', '175deeb5d', '1745b535d', '10462eb41', '1fd55557f', 'ce1700', '369e050c', '79b72eb8', '461f077d', '1a0dc6e5c', '11f507be9', 'f9e62aa5', '17f752084', '162620755', '11652a359', 'cb873477', '159c5a9b', '8b2131ed', '1c654f210', '1996b3634', '125eb1a4d', '1724837d6', '1bc0507f5', '14ca714', '1fdd39f56', '1048b331d', '175eddbf1', '175668bad', '174f6bb9f', '1044d11ef', '1fc375b90'] },
    { name: 'Commons File:Qr-code-ver-10.svg (version 10, has version information)', rows: ['1fcd5a11b4d5e7f', '105b7276b64a241', '174fa1eee8f9e5d', '1748bd12de6f25d', '174e2587f59b25d', '1055982c6d45c41', '1fd55555555557f', '16179c6816f00', '1eec067cbf3f62', '1c28fdd491c106d', '751b52ec11bc48', '1030279e36d1241', 'aca2f07ef70593', 'b22d77744e3364', '1a4740466129c83', '243514c0d6dba', '18592784b88def8', 'e88f3cac94daab', '55b548779cbd2a', '1a066b829014be4', '3458bcb1d60d73', '1415022b36a18a9', '13c5a1e46d6df36', 'b1c4e812f4b7b9', 'f63f943942477b', '12510eda7f690f', 'df33007e1a7dfe', '3193f9c6a1ab18', 'f521d55499b154', '131b7e9445bff10', 'df6b627c078df6', '22614fe9625729', '1145e23f2f7ad87', '1e1e3f191f2a578', '1d4a0d0776a88ca', '23bab96429bc66', '1c5b81ee1bb1775', '190675abaa140a5', '1e649b65e158a91', '79d88534ddf475', '16fd35ac4c9646c', 'c0b1e61bc264d8', 'b4e69708a00d01', 'c00906f3245b6b', '1d4e1a8f2c7de4b', '53aa0173766809', '14fe0cb2498d335', '1f0ec794d03726a', '755fefd9421fb', '116bbc70ceb17', '1fd09865418615c', '10527b34723ff14', '175379c7d65d3f7', '174e8b2a0c91253', '17497842afdfd1c', '104f0ddd44d5365', '1fc11aa59ffc0ab'] },
  ];
  for (const ref of REFERENCES) {
    const m = hexToMatrix(ref.rows);
    let d;
    try { d = decodeSymbol(m, { strict: false }); } catch (e) { check(`${ref.name}: decodes`, false, e.message); continue; }
    const desc = d.segments.map((s) => `${s.mode}:${JSON.stringify(s.text ?? new TextDecoder().decode(Uint8Array.from(s.bytes)))}`).join(' + ');
    check(`${ref.name}: valid (patterns, format, RS) -> ${d.version}-${d.ecc} mask ${d.mask}, ${desc}`, true);
    // Re-encode the same data codewords with the same level and mask: everything except the
    // data encoding itself (EC, interleaving, placement, masking, format, version info, function
    // patterns) must reproduce the other encoder's symbol exactly.
    const ours = Q.buildSymbol(d.dataCodewords, d.version, d.ecc, d.mask).modules;
    const diff = diffCount(ours, m);
    check(`${ref.name}: re-encoded symbol identical, all ${m.length ** 2} modules`, diff === 0, `${diff} modules differ`);
    // If it is plain byte mode with standard padding, qrMatrix itself must reproduce it.
    if (d.segments.length === 1 && d.segments[0].mode === 'byte' && d.paddingOk && d.text !== null) {
      const full = qrMatrix(d.text, { ecc: d.ecc, mask: d.mask, minVersion: d.version });
      check(`${ref.name}: qrMatrix(text) reproduces it from the text`, full.version === d.version && diffCount(full.modules, m) === 0);
    }
  }

  // ---- Round trips through the independent decoder.
  const capOK = (n, v, ecc) => n <= BYTE_CAPACITY[ecc][v - 1] && (v === 1 || n > BYTE_CAPACITY[ecc][v - 2]);
  function roundTrip(text, ecc, opts = {}) {
    const sym = qrMatrix(text, { ecc, ...opts });
    const n = new TextEncoder().encode(text).length;
    const d = decodeSymbol(sym.modules);
    if (d.text !== text) return `decoded ${JSON.stringify(d.text)}`;
    if (d.segments.length !== 1 || d.segments[0].mode !== 'byte') return 'not a single byte segment';
    if (d.version !== sym.version || d.ecc !== sym.ecc || d.mask !== sym.mask || sym.size !== sym.modules.length) return 'metadata mismatch';
    if (sym.ecc !== ecc) return 'ecc mismatch';
    if (!opts.minVersion && !capOK(n, sym.version, ecc)) return `version ${sym.version} not the smallest for ${n} bytes`;
    if (sym.modules.some((row) => row.some((v) => typeof v !== 'boolean'))) return 'non-boolean module';
    return null;
  }
  function runAll(label, cases) {
    const errors = [];
    let thrown = 0;
    for (const [text, ecc, opts] of cases) {
      try {
        const e = roundTrip(text, ecc, opts);
        if (e) errors.push(`${ecc} ${JSON.stringify(text.slice(0, 40))}: ${e}`);
      } catch (e) {
        if (e instanceof RangeError && new TextEncoder().encode(text).length > BYTE_CAPACITY[ecc][19]) thrown++;
        else errors.push(`${ecc} ${JSON.stringify(text.slice(0, 40))}: ${e.message}`);
      }
    }
    check(`${label}: ${cases.length - errors.length - thrown}/${cases.length} decoded correctly${thrown ? `, ${thrown} over the version 20 capacity correctly rejected` : ''}`, errors.length === 0, errors.slice(0, 5).join('\n        '));
  }

  const rand = rng(20261129);
  const pick = (s) => s[Math.floor(rand() * s.length)];
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
  const unicode = [...'àèéìòùÀÈÉÌÒÙçñßøåæœ€£¥©®°±µ½¿ΩπσЖжありがとう日本語中文한국어😀🎥📡🚀'];
  const randomStrings = [];
  for (let i = 0; i < 260; i++) {
    const len = 1 + Math.floor(rand() * 200);
    const utf8 = i % 2 === 1;
    let s = '';
    for (let j = 0; j < len; j++) s += utf8 && rand() < 0.25 ? pick(unicode) : pick(ascii);
    randomStrings.push(s);
  }
  const levels = ['L', 'M', 'Q', 'H'];
  runAll('260 random strings (1-200 chars, half with UTF-8) x 4 ECC levels', randomStrings.flatMap((s) => levels.map((ecc) => [s, ecc])));

  const urls = [
    'https://192.168.1.9:8443/cam/Ab3dEf9h',
    'https://10.0.0.254:8443/cam/Zz9_x-Y0',
    'http://192.168.178.21:8080/cam/abcdefgh',
    'https://liberacast.local:8443/cam/Ab3dEf9hQ2',
    'https://192.168.1.9:8443/cam/Ab3dEf9h?token=8f14e45fceea167a5a36dedd4bea2543',
    'https://my-very-long-hostname.home.arpa:8443/cam/Ab3dEf9hAb3dEf9h?x=1&y=2&z=%C3%A8',
  ];
  runAll('camera URLs (37-85 chars) x 4 ECC levels', urls.flatMap((u) => levels.map((ecc) => [u, ecc])));
  for (const u of urls.slice(0, 1)) {
    console.log(`        ${u}: ${levels.map((ecc) => { const s = qrMatrix(u, { ecc }); return `${ecc} -> v${s.version} (${s.size}x${s.size}) mask ${s.mask}`; }).join(', ')}`);
  }

  // Every version boundary: exactly at capacity (must use version v) and one byte over (v+1).
  const boundary = [];
  for (const ecc of levels) {
    for (let v = 1; v <= 20; v++) {
      const cap = BYTE_CAPACITY[ecc][v - 1];
      const s = Array.from({ length: cap + 1 }, () => pick(ascii)).join('');
      boundary.push([s.slice(0, cap), ecc], [s, ecc]);
    }
  }
  runAll('version boundaries (capacity and capacity+1, v1-20 x L/M/Q/H; covers all version-info blocks)', boundary);
  const exactVersions = levels.every((ecc) => BYTE_CAPACITY[ecc].every((cap, i) => qrMatrix('x'.repeat(cap), { ecc }).version === i + 1));
  check('text exactly at capacity of version v is encoded in version v (all 80 cases)', exactVersions);

  // Every forced mask, at a small, a medium and a large version.
  const maskTexts = ['a', 'x'.repeat(130), 'y'.repeat(400)];
  const maskCases = [];
  for (const text of maskTexts) for (let mask = 0; mask < 8; mask++) maskCases.push([text, 'M', { mask }]);
  runAll(`all 8 masks forced at versions ${maskTexts.map((t) => qrMatrix(t, { ecc: 'M' }).version).join(', ')}`, maskCases);
  runAll('minVersion option (1-byte text in versions 5, 7, 20)', [5, 7, 20].map((minVersion) => ['a', 'L', { minVersion }]));
  check('minVersion is honoured', qrMatrix('a', { minVersion: 7 }).version === 7 && qrMatrix('a', { minVersion: 20 }).version === 20);

  // Mask choice = minimum of the independent penalty implementation (ties -> lowest mask).
  const maskChoiceErrors = [];
  for (const [text, ecc] of [...urls.map((u) => [u, 'M']), ...randomStrings.filter((_, i) => i % 13 === 0).map((s) => [s, levels[s.length % 4]])]) {
    const scores = [0, 1, 2, 3, 4, 5, 6, 7].map((mask) => referencePenalty(qrMatrix(text, { ecc, mask }).modules).total);
    const best = scores.indexOf(Math.min(...scores));
    const chosen = qrMatrix(text, { ecc }).mask;
    if (chosen !== best) maskChoiceErrors.push(`${JSON.stringify(text.slice(0, 30))}: chose ${chosen}, scores ${scores}`);
  }
  check('automatic mask = lowest penalty by the reference implementation (26 symbols)', maskChoiceErrors.length === 0, maskChoiceErrors.join('\n        '));

  // Input validation.
  const throws = (fn) => { try { fn(); return false; } catch (e) { return e instanceof RangeError; } };
  check('too long text throws RangeError (859 bytes at L, 383 at H)', throws(() => qrMatrix('x'.repeat(859), { ecc: 'L' })) && throws(() => qrMatrix('x'.repeat(383), { ecc: 'H' })) && !throws(() => qrMatrix('x'.repeat(382), { ecc: 'H' })));
  check('invalid ecc / minVersion / mask throw RangeError', throws(() => qrMatrix('a', { ecc: 'X' })) && throws(() => qrMatrix('a', { minVersion: 21 })) && throws(() => qrMatrix('a', { mask: 8 })));
  check('lower-case ecc accepted and empty string encodes', qrMatrix('a', { ecc: 'q' }).ecc === 'Q' && safeDecode(qrMatrix('').modules).text === '');
});

// =============================================================================================
section('4. SVG rendering', () => {
  const url = 'https://192.168.1.9:8443/cam/Ab3dEf9h';
  const svg = qrSvg(url, { ecc: 'M', size: 232 });
  const sym = qrMatrix(url, { ecc: 'M' });
  const n = sym.size;
  const vb = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  check('SVG viewBox = size + 2 x 4-module quiet zone', vb && Number(vb[1]) === n + 8 && Number(vb[2]) === n + 8, vb?.[0]);
  check('SVG width/height = size option, crispEdges, single <path>', /width="232" height="232"/.test(svg) && /shape-rendering="crispEdges"/.test(svg) && (svg.match(/<path /g) || []).length === 1);
  check('SVG without size has no width/height', !/width=/.test(qrSvg(url).replace(/<rect[^>]*>/, '')));
  check('SVG colours applied and escaped', /fill="#123456"/.test(qrSvg(url, { dark: '#123456' })) && /fill="&quot;x&quot;"/.test(qrSvg(url, { light: '"x"' })));

  // Parse the path back into modules (it only uses "Mx yhNv1h-Nz" rectangles).
  const d = svg.match(/<path d="([^"]*)"/)[1];
  const dim = n + 8;
  const grid = Array.from({ length: dim }, () => new Array(dim).fill(false));
  const re = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/y;
  let parsedAll = true;
  let match;
  let consumed = 0;
  while ((match = re.exec(d))) {
    const [, x, y, w, w2] = match.map(Number);
    if (w !== w2) parsedAll = false;
    for (let i = 0; i < w; i++) {
      if (grid[y][x + i]) parsedAll = false; // overlapping rectangles
      grid[y][x + i] = true;
    }
    consumed = re.lastIndex;
  }
  check('SVG path fully parsed as non-overlapping module rectangles', parsedAll && consumed === d.length);
  const inner = grid.slice(4, 4 + n).map((row) => row.slice(4, 4 + n));
  const quietOk = grid.every((row, r) => row.every((v, c) => !v || (r >= 4 && r < 4 + n && c >= 4 && c < 4 + n)));
  check('SVG quiet zone (4 modules) is empty', quietOk);
  check('SVG modules equal qrMatrix modules', diffCount(inner, sym.modules) === 0);
  const svgDecoded = safeDecode(inner);
  check('SVG decodes back to the URL', svgDecoded.text === url, svgDecoded.error);

  // Rasterise (8 px per module) -> PGM -> PNG with ffmpeg, then read the PNG back and decode it.
  const scale = 8;
  const px = dim * scale;
  const pgm = Buffer.alloc(px * px);
  for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) pgm[y * px + x] = grid[Math.floor(y / scale)][Math.floor(x / scale)] ? 0 : 255;
  const tmp = os.tmpdir();
  const svgFile = path.join(tmp, 'liberacast-qr-test.svg');
  const pgmFile = path.join(tmp, 'liberacast-qr-test.pgm');
  const pngFile = path.join(tmp, 'liberacast-qr-test.png');
  fs.writeFileSync(svgFile, svg);
  fs.writeFileSync(pgmFile, Buffer.concat([Buffer.from(`P5\n${px} ${px}\n255\n`), pgm]));
  console.log(`        SVG: ${svgFile}`);
  let ffmpeg = process.env.FFMPEG_PATH;
  if (!ffmpeg) {
    try { ffmpeg = fs.readFileSync(path.join(root, '.env'), 'utf8').match(/^FFMPEG_PATH=(.*)$/m)?.[1].trim(); } catch { /* no .env */ }
  }
  ffmpeg ||= 'ffmpeg';
  let raw = null;
  try {
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', pgmFile, pngFile], { stdio: 'pipe' });
    raw = execFileSync(ffmpeg, ['-v', 'error', '-i', pngFile, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 26 });
  } catch (e) {
    console.log(`        (ffmpeg not available, PNG skipped: ${e.message.split('\n')[0]}) PGM: ${pgmFile}`);
  }
  if (raw) {
    const back = Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => raw[((r + 4) * scale + scale / 2) * px + (c + 4) * scale + scale / 2] < 128));
    const pngDecoded = safeDecode(back);
    check(`PNG written (${pngFile}) and decodes back to the URL`, raw.length === px * px && pngDecoded.text === url, pngDecoded.error);
  }
});

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
