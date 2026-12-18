// Fastest Nested JSON Flattener to Dotted CSV (v5)
//
// JSON array of objects -> CSV: nested plain objects become dotted
// columns, arrays stay compact JSON text, null/missing are empty
// cells, an empty object names no column. Header sorted in UTF-16
// code-unit order, LF line endings, a field quoted exactly when it
// holds a comma, quote, LF or CR (inner quotes doubled). When two
// paths flatten to the same column name (a dotted key next to a
// nested object), the cell recorded last in key order wins.
//
// Speed (JSON.parse decodes natively; a hand scanner measured far
// behind it, and so did a generated per-shape extractor: in fresh
// processes its compile + interpreter warm-up cost more than the
// trie walk it replaced on every shape except one narrow uniform
// table, and lost badly on deep and wide ones):
//  - One trie walk per row. Each trie node remembers its children
//    in discovery order, and because rows repeat their key order,
//    the walk matches the i-th enumerated key against the i-th
//    known child by identity before falling back to the node's
//    null-prototype dictionary (which keeps __proto__ and
//    constructor keys safe and resolves dotted-key collisions
//    through a shared column index). No hashing on the hot path.
//  - The first rows are recorded into one interleaved flat array
//    ([column, finished cell, ...]; number cells stay raw and the
//    output join converts them). Once the column set looks stable
//    and the table is dense enough, the walk switches to filling
//    a reused header-width cells array directly at sorted
//    positions -- no recording, no scatter pass. A column that
//    first appears after the switch aborts to a full recorded
//    rerun, so late columns stay correct.
//  - Very wide and sparse tables are built from sorted cells and
//    comma runs instead of joining a mostly-empty row array.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

const NEED_QUOTE = /[",\r\n]/;

// Wrap a field that is known to need quoting, doubling inner quotes.
function wrap(s) {
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

// Quote a field exactly when it holds , " LF or CR.
function esc(s) {
  return NEED_QUOTE.test(s) ? wrap(s) : s;
}

// Compact JSON text of an array, finished as a CSV cell. Two or
// more elements always put a comma in the JSON text, so those wrap
// unconditionally; shorter arrays go through the general check.
function arrCell(v) {
  const s = JSON.stringify(v);
  return v.length >= 2 ? wrap(s) : esc(s);
}

// Trie node: [children by key, column index or -1, full dotted
// name, child keys in discovery order, children in discovery
// order]. The column index is resolved lazily at the first leaf,
// so a node that only ever holds objects (or an empty object)
// names no column; two nodes whose dotted names collide share
// one column index.
function newNode(name) {
  return [Object.create(null), -1, name, [], []];
}

function solveTable(rows, speculative) {
  const colIndex = Object.create(null); // column name -> discovery index
  const colNames = [];
  const root = newNode('');
  const rec = []; // interleaved [column discovery index, cell, ...]
  const rowStart = new Int32Array(rows.length + 1); // in cell pairs

  function childOf(node, key) {
    let child = node[0][key];
    if (child === undefined) {
      child = newNode(node[2] === '' ? key : node[2] + '.' + key);
      node[0][key] = child;
      node[3].push(key);
      node[4].push(child);
    }
    return child;
  }

  function colOf(child) {
    let idx = child[1];
    if (idx < 0) {
      idx = colIndex[child[2]];
      if (idx === undefined) {
        idx = colNames.length;
        colIndex[child[2]] = idx;
        colNames.push(child[2]);
      }
      child[1] = idx;
    }
    return idx;
  }

  // Recorded walk: finish every cell into the flat rec array.
  function walkRec(obj, node) {
    const keys = node[3];
    const kids = node[4];
    let i = 0;
    for (const key in obj) {
      const v = obj[key];
      const child = keys[i] === key ? kids[i] : childOf(node, key);
      i++;
      const t = typeof v;
      if (t === 'object' && v !== null && !Array.isArray(v)) {
        walkRec(v, child);
        continue;
      }
      if (t === 'string') rec.push(colOf(child), esc(v));
      else if (t === 'number') rec.push(colOf(child), v);
      else if (t === 'boolean') rec.push(colOf(child), v ? 'true' : 'false');
      else if (v === null) rec.push(colOf(child), '');
      else rec.push(colOf(child), arrCell(v));
    }
  }

  function isRow(row) {
    return row !== null && typeof row === 'object' && !Array.isArray(row);
  }

  const probe = speculative ? Math.min(rows.length, 128) : rows.length;
  for (let r = 0; r < probe; r++) {
    rowStart[r] = rec.length >> 1;
    if (isRow(rows[r])) walkRec(rows[r], root);
  }

  const ncols0 = colNames.length;
  const avgCells = probe ? (rec.length >> 1) / probe : 0;
  const direct =
    speculative && rows.length > probe && ncols0 > 0 && ncols0 <= 128 && avgCells * 8 >= ncols0;

  if (!direct) {
    for (let r = probe; r < rows.length; r++) {
      rowStart[r] = rec.length >> 1;
      if (isRow(rows[r])) walkRec(rows[r], root);
    }
    rowStart[rows.length] = rec.length >> 1;
    return finishRec(rows, rec, rowStart, colNames, colIndex);
  }

  // Speculative direct mode: columns are assumed final. The probe
  // rows are emitted from their recordings, the rest are filled
  // straight into the cells array. Any key or leaf the probe never
  // saw (a late column, an empty object turning into a leaf, a
  // leaf turning into a nested object with new keys) bails to a
  // full recorded rerun on fresh state.
  const sorted = colNames.slice().sort(); // default UTF-16 code-unit order
  const pos = new Int32Array(ncols0); // discovery index -> header position
  for (let p = 0; p < ncols0; p++) pos[colIndex[sorted[p]]] = p;

  let out = sorted.map(esc).join(',') + '\n';
  const cells = new Array(ncols0).fill('');
  const probeCells = rec.length >> 1;
  for (let r = 0; r < probe; r++) {
    cells.fill('');
    const end = r + 1 < probe ? rowStart[r + 1] : probeCells;
    for (let k = rowStart[r]; k < end; k++) cells[pos[rec[2 * k]]] = rec[2 * k + 1];
    out += cells.join(',') + '\n';
  }

  let bailed = false;
  function walkDirect(obj, node) {
    const keys = node[3];
    const kids = node[4];
    let i = 0;
    for (const key in obj) {
      const v = obj[key];
      let child;
      if (keys[i] === key) {
        child = kids[i];
      } else {
        child = node[0][key];
        if (child === undefined) {
          bailed = true;
          return;
        }
      }
      i++;
      const t = typeof v;
      if (t === 'object' && v !== null && !Array.isArray(v)) {
        walkDirect(v, child);
        if (bailed) return;
        continue;
      }
      if (child[1] < 0) {
        bailed = true; // leaf where the probe only saw objects/empty
        return;
      }
      const p = pos[child[1]];
      if (t === 'string') cells[p] = esc(v);
      else if (t === 'number') cells[p] = v;
      else if (t === 'boolean') cells[p] = v ? 'true' : 'false';
      else if (v === null) cells[p] = '';
      else cells[p] = arrCell(v);
    }
  }

  for (let r = probe; r < rows.length; r++) {
    cells.fill('');
    if (isRow(rows[r])) walkDirect(rows[r], root);
    if (bailed) return solveTable(rows, false);
    out += cells.join(',') + '\n';
  }
  return out;
}

// Emit a fully recorded table: sort columns, then join each row
// from its recorded cells (or comma runs when very wide/sparse).
function finishRec(rows, rec, rowStart, colNames, colIndex) {
  const ncols = colNames.length;
  const sorted = colNames.slice().sort(); // default UTF-16 code-unit order
  const pos = new Int32Array(ncols); // discovery index -> header position
  for (let p = 0; p < ncols; p++) pos[colIndex[sorted[p]]] = p;

  let out = sorted.map(esc).join(',') + '\n';
  const ncells = rec.length >> 1;
  const avgCells = rows.length ? ncells / rows.length : 0;
  if (ncols > 200 && avgCells * 64 < ncols) {
    // Very wide and sparse: build each row from its sorted cells
    // and comma runs, skipping the wide join. The stable sort
    // leaves a duplicated column's cells in recording order, and
    // only the last one is emitted.
    const cellPos = new Int32Array(ncells);
    for (let k = 0; k < ncells; k++) cellPos[k] = pos[rec[2 * k]];
    // Prebuilt comma runs: every row reuses the same run strings
    // instead of allocating a fresh repeat per gap.
    const runs = [''];
    for (let i = 1; i <= ncols; i++) runs.push(runs[i - 1] + ',');
    const order = [];
    const segs = [];
    for (let r = 0; r < rows.length; r++) {
      order.length = 0;
      for (let k = rowStart[r]; k < rowStart[r + 1]; k++) order.push(k);
      order.sort((x, y) => cellPos[x] - cellPos[y]);
      segs.length = 0;
      let prev = -1;
      for (let i = 0; i < order.length; i++) {
        const k = order[i];
        const p = cellPos[k];
        if (i + 1 < order.length && cellPos[order[i + 1]] === p) continue;
        segs.push(runs[prev < 0 ? p : p - prev], rec[2 * k + 1]);
        prev = p;
      }
      segs.push(runs[order.length === 0 ? ncols - 1 : ncols - 1 - prev]);
      out += segs.join('') + '\n';
    }
  } else {
    const cells = new Array(ncols).fill('');
    for (let r = 0; r < rows.length; r++) {
      for (let k = rowStart[r]; k < rowStart[r + 1]; k++) {
        cells[pos[rec[2 * k]]] = rec[2 * k + 1];
      }
      out += cells.join(',') + '\n';
      for (let k = rowStart[r]; k < rowStart[r + 1]; k++) {
        cells[pos[rec[2 * k]]] = '';
      }
    }
  }
  return out;
}

function solve(text) {
  return solveTable(JSON.parse(text), true);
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
    const result = solve(readFileSync(inputDir + '/' + file, 'utf8'));
    const outPath = outputDir + '/' + file.slice(0, -3) + '.out';
    try {
      writeFileSync(outPath, result);
    } catch (e) {
      if (madeDir || e.code !== 'ENOENT') throw e;
      mkdirSync(outputDir, { recursive: true });
      madeDir = true;
      writeFileSync(outPath, result);
    }
  }
} else {
  process.stdout.write(solve(readFileSync(0, 'utf8')));
}
