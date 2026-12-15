// Fastest Nested JSON Flattener to Dotted CSV
// One JSON.parse, a path trie that interns every dotted column name once,
// sparse (column, cell) pairs per row, then a sorted remap streamed to CSV
// in chunks. Plain JavaScript in a .ts file: Node 22 runs it as-is.
import { readdirSync, readFileSync, openSync, writeSync, closeSync } from "node:fs";

const inName = readdirSync("/input")[0];
const rows = JSON.parse(readFileSync("/input/" + inName, "utf8"));
const outPath = "/output/" + inName.slice(0, -3) + ".out";

// A field is quoted exactly when it holds a comma, quote, LF or CR.
const NEEDS_QUOTE = /[,"\n\r]/;
function esc(s) {
  if (!NEEDS_QUOTE.test(s)) return s;
  return '"' + (s.indexOf('"') < 0 ? s : s.replaceAll('"', '""')) + '"';
}

// Column registry: provisional index per dotted name, in first-seen order.
const colNames = [];
const colIndex = Object.create(null); // name -> provisional index

// Path trie: node.ch maps a key to the child node for prefix + "." + key,
// so a dotted name string is built once per distinct path, never per row.
// node.c is the provisional column index once the path is seen as a leaf;
// a dotted key and the same nested path resolve to the same column because
// registration goes through colIndex by full name.
function makeNode(name) {
  return { n: name, c: -1, ch: Object.create(null) };
}
const root = makeNode("");

// Per-row sparse pairs, kept in two parallel arrays per row.
const rowIdx = new Array(rows.length);
const rowVal = new Array(rows.length);
let curIdx = null;
let curVal = null;

function walk(obj, node) {
  const ch = node.ch;
  for (const k in obj) {
    let child = ch[k];
    if (child === undefined) {
      child = makeNode(node.n === "" ? k : node.n + "." + k);
      ch[k] = child;
    }
    const v = obj[k];
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      walk(v, child); // plain object: flatten; {} adds no column
      continue;
    }
    let c = child.c;
    if (c < 0) {
      c = colIndex[child.n];
      if (c === undefined) {
        c = colNames.length;
        colIndex[child.n] = c;
        colNames.push(child.n);
      }
      child.c = c;
    }
    curIdx.push(c);
    if (v === null) {
      curVal.push("");
    } else {
      const t = typeof v;
      if (t === "string") {
        curVal.push(esc(v));
      } else if (t === "number") {
        curVal.push(String(v)); // same text JSON.stringify writes
      } else if (t === "boolean") {
        curVal.push(v ? "true" : "false");
      } else {
        // Array: compact JSON text. Only ',' and '"' can force CSV
        // quoting, since stringify escapes raw newlines in its strings.
        const s = JSON.stringify(v);
        curVal.push(s.indexOf(",") < 0 && s.indexOf('"') < 0
          ? s
          : '"' + s.replaceAll('"', '""') + '"');
      }
    }
  }
}

for (let i = 0; i < rows.length; i++) {
  curIdx = [];
  curVal = [];
  walk(rows[i], root);
  rowIdx[i] = curIdx;
  rowVal[i] = curVal;
}

// Header: JavaScript's default string order over the whole dotted names.
const sorted = colNames.slice().sort();
const ncols = sorted.length;
const rank = new Int32Array(ncols); // provisional index -> header position
for (let i = 0; i < ncols; i++) rank[colIndex[sorted[i]]] = i;

// Stream the output in ~64KiB chunks of whole lines.
const fd = openSync(outPath, "w");
const chunk = [];
let chunkLen = 0;
function emit(line) {
  chunk.push(line);
  chunkLen += line.length + 1;
  if (chunkLen >= 65536) {
    writeSync(fd, chunk.join("\n") + "\n");
    chunk.length = 0;
    chunkLen = 0;
  }
}

{
  const head = new Array(ncols);
  for (let i = 0; i < ncols; i++) head[i] = esc(sorted[i]);
  emit(head.join(","));
}

const dense = new Array(ncols);
for (let r = 0; r < rows.length; r++) {
  const idx = rowIdx[r];
  const val = rowVal[r];
  const k = idx.length;
  if (k === 0) {
    emit(ncols === 0 ? "" : ",".repeat(ncols - 1));
  } else if (k * 4 >= ncols) {
    // Dense row: place cells at their header positions and join once.
    dense.fill("");
    for (let i = 0; i < k; i++) dense[rank[idx[i]]] = val[i];
    emit(dense.join(","));
  } else {
    // Sparse row: order the few pairs by header position (insertion sort,
    // k is small here) and bridge the empty runs with comma repeats.
    for (let i = 0; i < k; i++) idx[i] = rank[idx[i]];
    for (let i = 1; i < k; i++) {
      const p = idx[i];
      const s = val[i];
      let j = i - 1;
      while (j >= 0 && idx[j] > p) {
        idx[j + 1] = idx[j];
        val[j + 1] = val[j];
        j--;
      }
      idx[j + 1] = p;
      val[j + 1] = s;
    }
    let line = ",".repeat(idx[0]) + val[0];
    for (let i = 1; i < k; i++) {
      line += ",".repeat(idx[i] - idx[i - 1]) + val[i];
    }
    emit(line + ",".repeat(ncols - 1 - idx[k - 1]));
  }
}
if (chunk.length > 0) writeSync(fd, chunk.join("\n") + "\n");
closeSync(fd);
