// Fastest Nested JSON Flattener to Dotted CSV
//
// Reads a JSON array of objects, flattens nested plain objects into
// dotted column names, keeps arrays as compact JSON text, and writes a
// CSV table: header sorted in JavaScript's default (UTF-16 code unit)
// string order, one LF-terminated line per row, a field quoted exactly
// when it holds a comma, a double quote, an LF or a CR (inner quotes
// doubled). Null and missing fields are empty cells; an empty object
// names no column.
//
// Speed strategy (least CPU; the kit's own timings put a hand-written
// scanner well behind the native parser):
//  - JSON.parse does the decoding natively (escapes, surrogate pairs,
//    number forms all exact); no per-character JS scanning.
//  - One recursive walk per row records cells into two flat arrays
//    (column index + finished CSV cell text), so the parsed tree is
//    touched exactly once and no per-row objects are built.
//  - Paths go through a trie keyed by segment: each node caches its
//    full dotted name and column index, so repeated shapes (the norm)
//    cost one small dictionary lookup per segment instead of building
//    and hashing the whole dotted name per cell -- decisive on deep
//    nesting. A null-prototype name map resolves the one collision a
//    trie cannot see, a dotted key naming the same column as a nested
//    path, and keeps __proto__/constructor keys safe.
//  - Cells are finished during the walk: numbers via String() (the
//    input already holds JSON.stringify's form), arrays via
//    JSON.stringify, quoting decided by one regex scan, with the
//    common multi-element array quoted directly (it always holds a
//    comma) without scanning for one.
//  - Output is built by string concatenation (measured faster than a
//    parts array). Rows are sparse arrays of header width filled at
//    sorted positions and joined natively, holes becoming empty
//    cells; when the table is wide and sparse (over 200 columns,
//    under an eighth of them filled per row) a row is instead built
//    from its sorted cells and comma runs, skipping the wide join.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

const NEED_QUOTE = /[",\r\n]/;

// Quote a field exactly when it holds , " LF or CR, doubling quotes.
function esc(s) {
  if (!NEED_QUOTE.test(s)) return s;
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

function solve(text) {
  const rows = JSON.parse(text);
  const colIndex = Object.create(null); // column name -> discovery index
  const colNames = [];
  const cellCol = []; // discovery index per recorded cell
  const cellVal = []; // finished CSV text per recorded cell
  const rowStart = new Int32Array(rows.length + 1);

  // Trie node: [children by key, column index or -1, full dotted name].
  // The column index is resolved lazily at the first leaf, so a node
  // that only ever holds objects (or an empty object) names no column.
  const root = [Object.create(null), -1, ''];
  function walk(obj, node) {
    const kids = node[0];
    for (const key in obj) {
      const v = obj[key];
      let child = kids[key];
      if (child === undefined) {
        child = [Object.create(null), -1, node[2] === '' ? key : node[2] + '.' + key];
        kids[key] = child;
      }
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        walk(v, child);
        continue;
      }
      if (child[1] < 0) {
        let idx = colIndex[child[2]];
        if (idx === undefined) {
          idx = colNames.length;
          colIndex[child[2]] = idx;
          colNames.push(child[2]);
        }
        child[1] = idx;
      }
      cellCol.push(child[1]);
      const t = typeof v;
      if (t === 'string') cellVal.push(esc(v));
      else if (t === 'number') cellVal.push(String(v));
      else if (t === 'boolean') cellVal.push(v ? 'true' : 'false');
      else if (v === null) cellVal.push('');
      else {
        // Array: compact JSON text. Two or more elements always hold a
        // comma, so quote directly; only inner quotes need doubling.
        const s = JSON.stringify(v);
        if (v.length >= 2) {
          cellVal.push('"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"');
        } else {
          cellVal.push(esc(s));
        }
      }
    }
  }

  for (let r = 0; r < rows.length; r++) {
    rowStart[r] = cellCol.length;
    walk(rows[r], root);
  }
  rowStart[rows.length] = cellCol.length;

  const ncols = colNames.length;
  const sorted = colNames.slice().sort(); // default UTF-16 code-unit order
  const pos = new Int32Array(ncols); // discovery index -> header position
  for (let p = 0; p < ncols; p++) pos[colIndex[sorted[p]]] = p;

  let out = sorted.map(esc).join(',') + '\n';
  const avgCells = rows.length ? cellCol.length / rows.length : 0;
  if (ncols > 200 && avgCells * 8 < ncols) {
    // Wide and sparse: build each row from its sorted cells + comma runs.
    const order = [];
    const segs = [];
    for (let r = 0; r < rows.length; r++) {
      order.length = 0;
      for (let k = rowStart[r]; k < rowStart[r + 1]; k++) order.push(k);
      order.sort((x, y) => pos[cellCol[x]] - pos[cellCol[y]]);
      segs.length = 0;
      let prev = -1;
      for (let i = 0; i < order.length; i++) {
        const k = order[i];
        const p = pos[cellCol[k]];
        segs.push(','.repeat(i === 0 ? p : p - prev), cellVal[k]);
        prev = p;
      }
      segs.push(','.repeat(order.length === 0 ? ncols - 1 : ncols - 1 - prev));
      out += segs.join('') + '\n';
    }
  } else {
    for (let r = 0; r < rows.length; r++) {
      const cells = new Array(ncols);
      for (let k = rowStart[r]; k < rowStart[r + 1]; k++) {
        cells[pos[cellCol[k]]] = cellVal[k];
      }
      out += cells.join(',') + '\n';
    }
  }
  return out;
}

// --- I/O: $MAKEFUN_INPUT_DIR/*.in -> $MAKEFUN_OUTPUT_DIR/*.out (falling
// back to /input and /output), else stdin -> stdout ---
const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
let inputFiles = null;
try {
  inputFiles = readdirSync(inputDir).filter((f) => f.endsWith('.in'));
} catch {
  inputFiles = null;
}

if (inputFiles !== null && inputFiles.length > 0) {
  let madeDir = false;
  for (const file of inputFiles) {
    const text = readFileSync(inputDir + '/' + file, 'utf8');
    const outPath = outputDir + '/' + file.slice(0, -3) + '.out';
    try {
      writeFileSync(outPath, solve(text));
    } catch (e) {
      if (madeDir || e.code !== 'ENOENT') throw e;
      mkdirSync(outputDir, { recursive: true });
      madeDir = true;
      writeFileSync(outPath, solve(text));
    }
  }
} else {
  process.stdout.write(solve(readFileSync(0, 'utf8')));
}
