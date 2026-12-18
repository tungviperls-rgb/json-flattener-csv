// Fastest Nested JSON Flattener to Dotted CSV (v2)
//
// JSON array of objects -> CSV: nested plain objects become dotted
// columns, arrays stay compact JSON text, null/missing are empty
// cells, an empty object names no column. Header sorted in UTF-16
// code-unit order, LF line endings, a field quoted exactly when it
// holds a comma, quote, LF or CR (inner quotes doubled).
//
// Speed (JSON.parse decodes natively; a hand scanner measured far
// behind it):
//  - Uniform-shape fast path: with enough rows, the first row's
//    shape compiles into a dedicated extractor (direct property
//    loads, leaf handling specialised by first-row types, cells
//    concatenated in sorted order). Every row is validated while
//    extracted -- plain-object nodes with exact key counts, no leaf
//    missing or turning nested -- so any shape change bails to the
//    generic path on the already-parsed rows. Key-count plus
//    presence pins the exact key set: no column dropped or invented.
//  - Generic path: one trie walk per row records finished cells in
//    flat arrays; trie nodes cache dotted name + column index, and
//    a null-prototype map resolves dotted-key collisions and keeps
//    __proto__/constructor safe. Output concatenates sparse-array
//    joins; only very wide/sparse tables (measured crossover:
//    filled cells under a sixty-fourth of the width) use comma runs.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';

const NEED_QUOTE = /[",\r\n]/;

// Quote a field exactly when it holds , " LF or CR, doubling quotes.
function esc(s) {
  if (s.length < 48) {
    if (!s.includes(',') && !s.includes('"') && !s.includes('\n') && !s.includes('\r')) return s;
  } else if (!NEED_QUOTE.test(s)) {
    return s;
  }
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

// Compact JSON text of an array, finished as a CSV cell.
function arrCell(v) {
  const s = JSON.stringify(v);
  if (v.length >= 2) {
    return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
  }
  return esc(s);
}

const BAIL = new Error('shape changed');

// Leaf finisher for the compiled extractor: anything the specialised
// inline checks did not claim. A missing leaf or a leaf that turned
// into a nested object means the shape changed -- bail to generic.
function cell(v) {
  const t = typeof v;
  if (t === 'string') return esc(v);
  if (t === 'number') return String(v);
  if (t === 'boolean') return v ? 'true' : 'false';
  if (v === null) return '';
  if (Array.isArray(v)) return arrCell(v);
  throw BAIL;
}

// Try the uniform-shape compiled extractor. Returns the CSV text, or
// null when the shape is not uniform (caller runs the generic path).
function solveUniform(rows) {
  const first = rows[0];
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return null;
  const nodes = [{ parent: -1, key: null, count: 0 }]; // root first
  const leaves = []; // {node, key, column, type of first value}
  const seenCols = new Set();
  let dup = false;
  (function scan(obj, nodeIdx, prefix) {
    const ks = Object.keys(obj);
    nodes[nodeIdx].count = ks.length;
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      const v = obj[k];
      const col = prefix === '' ? k : prefix + '.' + k;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        nodes.push({ parent: nodeIdx, key: k, count: 0 });
        scan(v, nodes.length - 1, col);
      } else {
        if (seenCols.has(col)) dup = true;
        seenCols.add(col);
        leaves.push({ node: nodeIdx, key: k, col, type: v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v });
      }
    }
  })(first, 0, '');
  // A duplicated column (dotted key vs nested path) has last-wins
  // semantics only the generic path reproduces. Compiling also has a
  // fixed cold cost that grows with the leaf count: measured in fresh
  // processes, a 100-leaf extractor over 2,000 rows lost to the
  // generic path despite winning warm, so wide shapes only compile
  // when there are enough rows to amortise it.
  if (dup || leaves.length === 0 || nodes.length > 2048) return null;
  if (leaves.length > 32 && rows.length < leaves.length * 200) return null;

  // Sample gate: shape-check a few rows before paying the compile
  // cost, so mixed/sparse tables reach the generic path almost free.
  // The compiled extractor still validates every row it touches.
  const parents = new Array(nodes.length);
  const sampleEnd = Math.min(rows.length, 17);
  for (let r = 1; r < sampleEnd; r++) {
    if (rows[r] === null || typeof rows[r] !== 'object' || Array.isArray(rows[r])) return null;
    parents[0] = rows[r];
    for (let i = 1; i < nodes.length; i++) {
      const o = parents[nodes[i].parent][nodes[i].key];
      if (o === null || typeof o !== 'object' || Array.isArray(o)) return null;
      parents[i] = o;
    }
    for (let i = 0; i < nodes.length; i++) {
      if (Object.keys(parents[i]).length !== nodes[i].count) return null;
    }
    for (let i = 0; i < leaves.length; i++) {
      const v = parents[leaves[i].node][leaves[i].key];
      if (v === undefined || (v !== null && typeof v === 'object' && !Array.isArray(v))) return null;
    }
  }
  leaves.sort((a, b) => (a.col < b.col ? -1 : a.col > b.col ? 1 : 0));

  let src = 'return function(r,esc,cell,arr,keys){var v';
  for (let i = 0; i < nodes.length; i++) src += ',a' + i;
  src += ';a0=r;';
  for (let i = 1; i < nodes.length; i++) {
    src += 'a' + i + '=a' + nodes[i].parent + '[' + JSON.stringify(nodes[i].key) + '];';
    src += 'if(a' + i + "===null||typeof a" + i + "!=='object'||Array.isArray(a" + i + '))return null;';
  }
  for (let i = 0; i < nodes.length; i++) {
    src += 'if(keys(a' + i + ').length!==' + nodes[i].count + ')return null;';
  }
  const exprs = leaves.map((leaf) => {
    const load = '(v=a' + leaf.node + '[' + JSON.stringify(leaf.key) + '],';
    if (leaf.type === 'string') return load + "typeof v==='string'?esc(v):cell(v))";
    if (leaf.type === 'number') return load + "typeof v==='number'?String(v):cell(v))";
    if (leaf.type === 'boolean') return load + "v===true?'true':v===false?'false':cell(v))";
    if (leaf.type === 'null') return load + "v===null?'':cell(v))";
    return load + 'Array.isArray(v)?arr(v):cell(v))'; // array leaf
  });
  src += 'return ' + exprs.join("+\',\'+") + ';};';

  let extract;
  try {
    extract = new Function(src)();
  } catch {
    return null;
  }
  let out = leaves.map((leaf) => esc(leaf.col)).join(',') + '\n';
  try {
    for (let r = 0; r < rows.length; r++) {
      const line = extract(rows[r], esc, cell, arrCell, Object.keys);
      if (line === null) return null;
      out += line + '\n';
    }
  } catch (e) {
    if (e === BAIL) return null;
    throw e;
  }
  return out;
}

// Generic path: trie walk over every row, then sparse-array join.
function solveGeneric(rows) {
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
      const t = typeof v;
      if (t === 'object' && v !== null && !Array.isArray(v)) {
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
      if (t === 'string') cellVal.push(esc(v));
      else if (t === 'number') cellVal.push(String(v));
      else if (t === 'boolean') cellVal.push(v ? 'true' : 'false');
      else if (v === null) cellVal.push('');
      else {
        const s = JSON.stringify(v);
        if (v.length >= 2) cellVal.push('"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"');
        else cellVal.push(esc(s));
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
  if (ncols > 200 && avgCells * 64 < ncols) {
    // Very wide and sparse: build each row from its sorted cells and
    // comma runs, skipping the wide join.
    const cellPos = new Int32Array(cellCol.length);
    for (let k = 0; k < cellCol.length; k++) cellPos[k] = pos[cellCol[k]];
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
        // A duplicated column (dotted key vs nested path) keeps the
        // last recorded cell, as the dense branch does; the stable
        // sort leaves equal positions in recording order.
        if (i + 1 < order.length && cellPos[order[i + 1]] === p) continue;
        segs.push(','.repeat(prev < 0 ? p : p - prev), cellVal[k]);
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

function solve(text) {
  const rows = JSON.parse(text);
  // Compiling an extractor only pays off over enough rows; below the
  // threshold (and whenever the shape is not uniform) the generic
  // path runs on the same parsed rows, so nothing is parsed twice.
  if (rows.length >= 96) {
    const out = solveUniform(rows);
    if (out !== null) return out;
  }
  return solveGeneric(rows);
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
