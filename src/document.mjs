// Document loading: text extraction with positions for PDF, plain text, layout JSON, and image sidecars.
// Linear scans only. No regular expressions with ambiguous whitespace.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_FILE_BYTES = 20_000_000;
const MAX_STREAM_BYTES = 40_000_000;
const MAX_LINES = 20000;

export class InputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InputError";
    this.code = code;
  }
}

function isObj(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o);
}

function latin1(buf, start, end) {
  return buf.toString("latin1", start, end);
}

function isWs(c) {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
}

function isDelim(c) {
  return isWs(c) || c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;
}

// ---------- PDF ----------

function findAll(buf, needle, limit) {
  const out = [];
  let from = 0;
  const n = Buffer.from(needle, "latin1");
  while (out.length < limit) {
    const i = buf.indexOf(n, from);
    if (i < 0) break;
    out.push(i);
    from = i + n.length;
  }
  return out;
}

// First collected offset >= pos, or -1. Cursors only move forward because callers ask in increasing order.
function nextAtOrAfter(list, pos, cursor) {
  let i = cursor.i;
  while (i < list.length && list[i] < pos) i++;
  cursor.i = i;
  return i < list.length ? list[i] : -1;
}

function parsePdfObjects(buf) {
  const objects = new Map();
  const objMarks = findAll(buf, " obj", 200000);
  // Collect boundary markers once, then look each one up with a forward cursor, so the whole
  // scan is linear even when objects never close (NGDA-05).
  const endobjMarks = findAll(buf, "endobj", 1000000);
  const streamMarks = findAll(buf, "stream", 1000000);
  const endstreamMarks = findAll(buf, "endstream", 1000000);
  const endobjCur = { i: 0 };
  const streamCur = { i: 0 };
  const endstreamCur = { i: 0 };
  for (let oi = 0; oi < objMarks.length; oi++) {
    const mark = objMarks[oi];
    // walk back over " <gen> <num>"
    let i = mark - 1;
    while (i >= 0 && buf[i] === 0x20) i--;
    const genEnd = i + 1;
    while (i >= 0 && buf[i] >= 0x30 && buf[i] <= 0x39) i--;
    if (genEnd === i + 1) continue;
    if (i < 0 || buf[i] !== 0x20) continue;
    while (i >= 0 && buf[i] === 0x20) i--;
    const numEnd = i + 1;
    while (i >= 0 && buf[i] >= 0x30 && buf[i] <= 0x39) i--;
    if (numEnd === i + 1) continue;
    const num = Number(latin1(buf, i + 1, numEnd));
    const bodyStart = mark + 4;
    let bodyEnd = nextAtOrAfter(endobjMarks, bodyStart, endobjCur);
    if (bodyEnd < 0) {
      // No endobj follows. Without a close marker the body would run to EOF, and copying that
      // suffix for every object is quadratic. Stop at the next object marker instead (NGDA-05).
      bodyEnd = buf.length;
      if (oi + 1 < objMarks.length && objMarks[oi + 1] >= bodyStart && objMarks[oi + 1] < bodyEnd) bodyEnd = objMarks[oi + 1];
    }
    const streamKw = nextAtOrAfter(streamMarks, bodyStart, streamCur);
    let dictEnd = bodyEnd;
    let stream = null;
    if (streamKw >= 0 && streamKw < bodyEnd) {
      dictEnd = streamKw;
      let s = streamKw + 6;
      if (buf[s] === 0x0d) s++;
      if (buf[s] === 0x0a) s++;
      let e = nextAtOrAfter(endstreamMarks, s, endstreamCur);
      if (e < 0 || e > bodyEnd + 9) e = bodyEnd;
      while (e > s && (buf[e - 1] === 0x0a || buf[e - 1] === 0x0d)) e--;
      stream = buf.subarray(s, e);
    }
    objects.set(num, { num, dict: latin1(buf, bodyStart, dictEnd), stream });
  }
  return objects;
}

function dictNumber(dict, key) {
  const i = dict.indexOf(key);
  if (i < 0) return null;
  let j = i + key.length;
  while (j < dict.length && dict.charCodeAt(j) === 0x20) j++;
  let k = j;
  while (k < dict.length && ((dict.charCodeAt(k) >= 48 && dict.charCodeAt(k) <= 57) || dict.charCodeAt(k) === 46 || dict.charCodeAt(k) === 45)) k++;
  if (k === j) return null;
  const n = Number(dict.slice(j, k));
  return Number.isFinite(n) ? n : null;
}

function dictRefs(dict, key) {
  // returns object numbers referenced after key, for "N G R" or "[ N G R ... ]"
  const i = dict.indexOf(key);
  if (i < 0) return [];
  let j = i + key.length;
  while (j < dict.length && dict.charCodeAt(j) === 0x20) j++;
  let end = dict.length;
  if (dict[j] === "[") {
    const close = dict.indexOf("]", j);
    end = close < 0 ? dict.length : close;
    j++;
  }
  const seg = dict.slice(j, end);
  const refs = [];
  const toks = [];
  let cur = "";
  for (let k = 0; k <= seg.length; k++) {
    const ch = k < seg.length ? seg[k] : " ";
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") {
      if (cur) toks.push(cur);
      cur = "";
    } else cur += ch;
  }
  for (let t = 0; t + 2 < toks.length; t++) {
    if (toks[t + 2] === "R" && /^\d+$/.test(toks[t]) && /^\d+$/.test(toks[t + 1])) {
      refs.push(Number(toks[t]));
      t += 2;
    }
  }
  if (dict[i + key.length] !== undefined && refs.length === 0 && dict[j - 1] !== "[") return refs;
  return refs;
}

function mediaBox(dict) {
  const i = dict.indexOf("/MediaBox");
  if (i < 0) return null;
  const open = dict.indexOf("[", i);
  const close = open < 0 ? -1 : dict.indexOf("]", open);
  if (open < 0 || close < 0 || close - open > 200) return null;
  const nums = dict.slice(open + 1, close).trim().split(/[\s]+/).map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) return null;
  const w = Math.abs(nums[2] - nums[0]);
  const h = Math.abs(nums[3] - nums[1]);
  if (w <= 0 || h <= 0) return null;
  return { x0: Math.min(nums[0], nums[2]), y0: Math.min(nums[1], nums[3]), w, h };
}

function decodeStream(obj) {
  if (!obj || !obj.stream) return null;
  if (obj.dict.includes("/FlateDecode")) {
    try {
      return zlib.inflateSync(obj.stream, { maxOutputLength: MAX_STREAM_BYTES });
    } catch {
      try {
        return zlib.inflateRawSync(obj.stream, { maxOutputLength: MAX_STREAM_BYTES });
      } catch {
        return null;
      }
    }
  }
  if (obj.dict.includes("/Filter")) return null; // unsupported filter
  return obj.stream;
}

// Tokenize a PDF content stream into operands and operators. Linear.
function tokenizeContent(buf) {
  const tokens = [];
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const c = buf[i];
    if (isWs(c)) { i++; continue; }
    if (c === 0x25) { // % comment
      while (i < n && buf[i] !== 0x0a && buf[i] !== 0x0d) i++;
      continue;
    }
    if (c === 0x28) { // literal string
      let depth = 1;
      i++;
      let out = "";
      while (i < n && depth > 0) {
        const ch = buf[i];
        if (ch === 0x5c) {
          const nx = buf[i + 1];
          if (nx === 0x6e) out += "\n";
          else if (nx === 0x72) out += "\r";
          else if (nx === 0x74) out += "\t";
          else if (nx === 0x62) out += "\b";
          else if (nx === 0x66) out += "\f";
          else if (nx >= 0x30 && nx <= 0x37) {
            let oct = "";
            let k = i + 1;
            while (k < n && oct.length < 3 && buf[k] >= 0x30 && buf[k] <= 0x37) { oct += String.fromCharCode(buf[k]); k++; }
            out += String.fromCharCode(parseInt(oct, 8));
            i = k;
            continue;
          } else if (nx === 0x0a) { /* line continuation */ }
          else if (nx === 0x0d) { if (buf[i + 2] === 0x0a) i++; }
          else out += String.fromCharCode(nx);
          i += 2;
          continue;
        }
        if (ch === 0x28) depth++;
        if (ch === 0x29) { depth--; if (depth === 0) { i++; break; } }
        out += String.fromCharCode(ch);
        i++;
      }
      tokens.push({ t: "str", v: out });
      continue;
    }
    if (c === 0x3c && buf[i + 1] === 0x3c) { // dict start, skip as marker
      tokens.push({ t: "op", v: "<<" });
      i += 2;
      continue;
    }
    if (c === 0x3e && buf[i + 1] === 0x3e) {
      tokens.push({ t: "op", v: ">>" });
      i += 2;
      continue;
    }
    if (c === 0x3c) { // hex string
      i++;
      let hex = "";
      while (i < n && buf[i] !== 0x3e) {
        const ch = buf[i];
        if (!isWs(ch)) hex += String.fromCharCode(ch);
        i++;
      }
      i++;
      if (hex.length % 2 === 1) hex += "0";
      let out = "";
      for (let k = 0; k + 1 < hex.length; k += 2) {
        const v = parseInt(hex.slice(k, k + 2), 16);
        if (Number.isFinite(v)) out += String.fromCharCode(v);
      }
      tokens.push({ t: "str", v: out });
      continue;
    }
    if (c === 0x5b) { tokens.push({ t: "arr", v: "[" }); i++; continue; }
    if (c === 0x5d) { tokens.push({ t: "arr", v: "]" }); i++; continue; }
    if (c === 0x2f) { // name
      let j = i + 1;
      while (j < n && !isDelim(buf[j])) j++;
      tokens.push({ t: "name", v: latin1(buf, i, j) });
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !isDelim(buf[j])) j++;
    if (j === i) { i++; continue; }
    const word = latin1(buf, i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) tokens.push({ t: "num", v: Number(word) });
    else tokens.push({ t: "op", v: word });
  }
  return tokens;
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

// Extract text runs with positions from one content stream.
function extractRuns(content, page) {
  const tokens = tokenizeContent(content);
  const runs = [];
  let fontSize = 12;
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  const stack = [];
  let inText = false;
  const mul = (a, b) => [
    a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
  ];
  const translate = (tx, ty) => {
    tlm = mul([1, 0, 0, 1, tx, ty], tlm);
    tm = tlm.slice();
  };
  const show = (text, advanceAdjust) => {
    if (text.length === 0) return;
    const scale = Math.hypot(tm[0], tm[1]) || 1;
    const size = fontSize * scale;
    const width = text.length * 0.6 * size;
    const x = tm[4];
    const y = tm[5];
    runs.push({ text, x, y, w: width, size });
    const adv = width + (advanceAdjust || 0) * scale;
    tm = mul([1, 0, 0, 1, adv / scale, 0], tm);
  };
  let operands = [];
  let arrayDepth = 0;
  let arrayItems = [];
  for (const tok of tokens) {
    if (tok.t === "arr" && tok.v === "[") { arrayDepth++; arrayItems = []; continue; }
    if (tok.t === "arr" && tok.v === "]") { arrayDepth = 0; operands.push({ t: "array", v: arrayItems }); continue; }
    if (arrayDepth > 0) { arrayItems.push(tok); continue; }
    if (tok.t !== "op") { operands.push(tok); if (operands.length > 64) operands.shift(); continue; }
    const op = tok.v;
    const nums = operands.filter((o) => o.t === "num").map((o) => o.v);
    if (op === "BT") { inText = true; tm = [1, 0, 0, 1, 0, 0]; tlm = tm.slice(); }
    else if (op === "ET") inText = false;
    else if (op === "Tf") { if (nums.length >= 1) fontSize = Math.abs(nums[nums.length - 1]) || fontSize; }
    else if (op === "TL") { if (nums.length >= 1) leading = nums[nums.length - 1]; }
    else if (op === "Td") { if (nums.length >= 2) translate(nums[nums.length - 2], nums[nums.length - 1]); }
    else if (op === "TD") { if (nums.length >= 2) { leading = -nums[nums.length - 1]; translate(nums[nums.length - 2], nums[nums.length - 1]); } }
    else if (op === "Tm") { if (nums.length >= 6) { tlm = nums.slice(nums.length - 6); tm = tlm.slice(); } }
    else if (op === "T*") translate(0, -leading);
    else if (op === "Tj") { const s = operands.filter((o) => o.t === "str").pop(); if (s && inText) show(s.v, 0); }
    else if (op === "'" || op === '"') { translate(0, -leading); const s = operands.filter((o) => o.t === "str").pop(); if (s) show(s.v, 0); }
    else if (op === "TJ") {
      const arr = operands.filter((o) => o.t === "array").pop();
      if (arr && inText) {
        let piece = "";
        const scale = Math.hypot(tm[0], tm[1]) || 1;
        for (const it of arr.v) {
          if (it.t === "str") piece += it.v;
          else if (it.t === "num" && it.v <= -180) piece += " ";
        }
        // width adjustment: sum of kerning numbers
        let kern = 0;
        for (const it of arr.v) if (it.t === "num") kern += it.v;
        const startX = tm[4];
        const startY = tm[5];
        const size = fontSize * scale;
        const text = piece;
        if (text.length > 0) {
          const width = Math.max(0, text.length * 0.6 * size - (kern / 1000) * size);
          runs.push({ text, x: startX, y: startY, w: width, size });
          tm = mul([1, 0, 0, 1, width / scale, 0], tm);
        }
      }
    } else if (op === "q") stack.push(null);
    else if (op === "Q") stack.pop();
    operands = [];
  }
  return runs;
}

function runsToLines(runs, box) {
  // group runs by baseline y (tolerance 2 units), then sort by x
  const sorted = runs.slice().sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const groups = [];
  for (const r of sorted) {
    const g = groups.length ? groups[groups.length - 1] : null;
    if (g && Math.abs(g.y - r.y) <= 2) g.runs.push(r);
    else groups.push({ y: r.y, runs: [r] });
    if (groups.length > MAX_LINES) break;
  }
  const lines = [];
  for (const g of groups) {
    g.runs.sort((a, b) => a.x - b.x);
    let text = "";
    let x0 = Infinity, x1 = -Infinity, size = 0;
    let prevEnd = null;
    for (const r of g.runs) {
      if (prevEnd !== null && r.x - prevEnd > r.size * 0.2 && !text.endsWith(" ") && !r.text.startsWith(" ")) text += " ";
      text += r.text;
      x0 = Math.min(x0, r.x);
      x1 = Math.max(x1, r.x + r.w);
      size = Math.max(size, r.size);
      prevEnd = r.x + r.w;
    }
    text = collapseSpaces(text).trim();
    if (!text) continue;
    const top = g.y + size * 0.8;
    lines.push({
      text,
      bbox: [
        round4(clamp01((x0 - box.x0) / box.w)),
        round4(clamp01(1 - (top - box.y0) / box.h)),
        round4(clamp01((x1 - x0) / box.w)),
        round4(clamp01((size * 1.1) / box.h)),
      ],
    });
  }
  return lines;
}

export function collapseSpaces(s) {
  let out = "";
  let space = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0xa0) {
      space = true;
      continue;
    }
    if (space && out.length) out += " ";
    space = false;
    out += s[i];
  }
  return out;
}

export function parsePdf(buf) {
  if (latin1(buf, 0, 5) !== "%PDF-") throw new InputError("NOT_PDF", "File does not start with a PDF header.");
  const objects = parsePdfObjects(buf);
  const pages = [];
  const pageObjs = [];
  for (const obj of objects.values()) {
    if (obj.dict.includes("/Type /Page") && !obj.dict.includes("/Type /Pages")) pageObjs.push(obj);
    else if (obj.dict.includes("/Type/Page") && !obj.dict.includes("/Type/Pages")) pageObjs.push(obj);
  }
  pageObjs.sort((a, b) => a.num - b.num);
  // Try to order pages by the Pages tree kids when available.
  let ordered = pageObjs;
  for (const obj of objects.values()) {
    if (obj.dict.includes("/Type /Pages") || obj.dict.includes("/Type/Pages")) {
      const kids = dictRefs(obj.dict, "/Kids").filter((n) => pageObjs.some((p) => p.num === n));
      if (kids.length === pageObjs.length && kids.length > 0) ordered = kids.map((n) => objects.get(n));
      break;
    }
  }
  let pageNo = 0;
  for (const p of ordered) {
    pageNo++;
    const box = mediaBox(p.dict) || { x0: 0, y0: 0, w: 612, h: 792 };
    const contentRefs = dictRefs(p.dict, "/Contents");
    let runs = [];
    let unsupported = false;
    for (const ref of contentRefs) {
      const c = objects.get(ref);
      const decoded = decodeStream(c);
      if (!decoded) { if (c && c.stream) unsupported = true; continue; }
      runs = runs.concat(extractRuns(decoded, p));
    }
    const lines = runsToLines(runs, box);
    pages.push({ page: pageNo, width: box.w, height: box.h, lines, text_layer: lines.length > 0, unsupported_filter: unsupported });
  }
  return { kind: "pdf", pages };
}

// ---------- text, layout JSON, images ----------

function textToPages(text) {
  const rawPages = text.split("\f");
  const pages = [];
  let pageNo = 0;
  for (const rp of rawPages) {
    pageNo++;
    const rawLines = rp.split("\n");
    const lines = [];
    const count = Math.max(rawLines.length, 1);
    for (let i = 0; i < rawLines.length && lines.length < MAX_LINES; i++) {
      const t = collapseSpaces(rawLines[i].replace(/\r/g, "")).trim();
      if (!t) continue;
      const y = 0.05 + (i / Math.max(count, 40)) * 0.9;
      lines.push({ text: t, bbox: [0.06, round4(Math.min(y, 0.97)), round4(Math.min(0.88, 0.008 * t.length + 0.02)), 0.018] });
    }
    pages.push({ page: pageNo, width: 612, height: 792, lines, text_layer: lines.length > 0 });
  }
  return pages;
}

function validBbox(b) {
  return Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === "number" && Number.isFinite(n));
}

function normalizeLayout(json) {
  if (!isObj(json) || !Array.isArray(json.pages)) throw new InputError("BAD_LAYOUT", "Layout JSON must have a pages array.");
  const pages = [];
  let idx = 0;
  for (const p of json.pages) {
    idx++;
    if (!isObj(p)) continue;
    const lines = [];
    if (Array.isArray(p.lines)) {
      for (const l of p.lines) {
        if (typeof l === "string") lines.push({ text: collapseSpaces(l).trim(), bbox: null });
        else if (isObj(l) && typeof l.text === "string") lines.push({ text: collapseSpaces(l.text).trim(), bbox: validBbox(l.bbox) ? l.bbox.map((n) => round4(clamp01(n))) : null });
      }
    }
    pages.push({
      page: Number.isInteger(p.page) ? p.page : idx,
      width: typeof p.width === "number" && p.width > 0 ? p.width : 612,
      height: typeof p.height === "number" && p.height > 0 ? p.height : 792,
      lines: lines.filter((l) => l.text),
      text_layer: lines.length > 0,
    });
  }
  return { kind: typeof json.kind === "string" ? json.kind : "layout", document_id: typeof json.document_id === "string" ? json.document_id : null, pages };
}

export function imageDimensions(buf) {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: "image/png" };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { type: "jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), mime: "image/jpeg" };
      }
      if (len < 2) break;
      i += 2 + len;
    }
    return { type: "jpeg", width: 0, height: 0, mime: "image/jpeg" };
  }
  return null;
}

export const SUPPORTED_EXT = new Set([".pdf", ".txt", ".json", ".png", ".jpg", ".jpeg"]);

export function isSidecarName(name) {
  return name.endsWith(".layout.json") || name.endsWith(".replay.json");
}

/**
 * Load a document from a path. Returns { name, path, kind, pages, image?, sidecar_replay? }.
 * Throws InputError for unsupported or malformed input. Read failures propagate with err.code.
 */
// Sidecars are read only when they are regular files within MAX_FILE_BYTES. lstat runs first,
// so symlinks are not followed and FIFOs or devices are never opened (NGDA-04).
function readSidecar(cand, skips) {
  let st;
  try {
    st = fs.lstatSync(cand);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return { status: "missing" };
    skips.push({ name: path.basename(cand), reason: "unreadable sidecar" });
    return { status: "skip" };
  }
  if (st.isSymbolicLink()) {
    skips.push({ name: path.basename(cand), reason: "sidecar symlink skipped" });
    return { status: "skip" };
  }
  if (!st.isFile()) {
    skips.push({ name: path.basename(cand), reason: "sidecar is not a regular file" });
    return { status: "skip" };
  }
  if (st.size > MAX_FILE_BYTES) {
    skips.push({ name: path.basename(cand), reason: "sidecar too large" });
    return { status: "skip" };
  }
  let fd;
  try {
    fd = fs.openSync(cand, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch {
    skips.push({ name: path.basename(cand), reason: "unreadable sidecar" });
    return { status: "skip" };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_FILE_BYTES) {
      skips.push({ name: path.basename(cand), reason: fst.isFile() ? "sidecar too large" : "sidecar is not a regular file" });
      return { status: "skip" };
    }
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < fst.size) {
      const n = fs.readSync(fd, buf, off, fst.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { status: "ok", text: buf.subarray(0, off).toString("utf8") };
  } catch {
    skips.push({ name: path.basename(cand), reason: "unreadable sidecar" });
    return { status: "skip" };
  } finally {
    fs.closeSync(fd);
  }
}

export function loadDocument(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new InputError("NOT_FILE", "Input is not a regular file.");
  if (st.size > MAX_FILE_BYTES) throw new InputError("TOO_LARGE", "Input file is larger than the allowed limit.");
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const name = path.basename(filePath);
  if (ext === ".pdf") {
    const d = parsePdf(buf);
    return { name, kind: "pdf", ...d, bytes: buf.length };
  }
  if (ext === ".txt") {
    return { name, kind: "text", pages: textToPages(buf.toString("utf8")), bytes: buf.length };
  }
  if (ext === ".json") {
    let json;
    try { json = JSON.parse(buf.toString("utf8")); } catch { throw new InputError("BAD_JSON", "Input JSON could not be parsed."); }
    const d = normalizeLayout(json);
    return { name, ...d, bytes: buf.length };
  }
  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg") {
    const dim = imageDimensions(buf);
    if (!dim) throw new InputError("BAD_IMAGE", "Image header is not a PNG or JPEG.");
    const base = filePath.slice(0, filePath.length - ext.length);
    let pages = [{ page: 1, width: dim.width || 1, height: dim.height || 1, lines: [], text_layer: false }];
    let sidecar = null;
    const sidecarSkips = [];
    for (const cand of [base + ".layout.json", filePath + ".layout.json"]) {
      const side = readSidecar(cand, sidecarSkips);
      if (side.status === "ok") {
        let json;
        try { json = JSON.parse(side.text); } catch { throw new InputError("BAD_LAYOUT", "Image layout sidecar could not be parsed."); }
        const d = normalizeLayout(json);
        pages = d.pages.map((p) => ({ ...p, width: dim.width || p.width, height: dim.height || p.height }));
        sidecar = path.basename(cand);
        break;
      }
    }
    return { name, kind: "image", pages, image: { mime: dim.mime, width: dim.width, height: dim.height, base64: buf.toString("base64") }, layout_sidecar: sidecar, sidecar_skips: sidecarSkips, bytes: buf.length };
  }
  throw new InputError("UNSUPPORTED", "Unsupported input type. Use PDF, TXT, JSON layout, PNG, or JPEG.");
}

export function loadReplay(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const base = filePath.slice(0, filePath.length - ext.length);
  const sidecarSkips = [];
  for (const cand of [base + ".replay.json", filePath + ".replay.json"]) {
    const side = readSidecar(cand, sidecarSkips);
    if (side.status === "ok") {
      try {
        return { path: cand, body: JSON.parse(side.text), sidecar_skips: sidecarSkips };
      } catch {
        throw new InputError("BAD_REPLAY", "Replay file could not be parsed.");
      }
    }
  }
  if (sidecarSkips.length) return { path: null, body: null, skipped: true, sidecar_skips: sidecarSkips };
  return null;
}
