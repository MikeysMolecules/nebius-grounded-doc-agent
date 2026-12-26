// Grounded extraction and visual evidence receipt engine.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadDocument, loadReplay, collapseSpaces, isSidecarName, SUPPORTED_EXT, InputError } from "./document.mjs";
import { createNebiusClient, classifyCompletion, DEFAULT_MODEL, normalizeOptions, NebiusClientError } from "./nebius-client.mjs";

export const VERSION = "0.1.0";
export const RECEIPT_SCHEMA = "nebius-grounded-doc-agent.receipt.v1";
const MAX_FILES = 500;
const MAX_DEPTH = 20;
const SKIP_DIRS = new Set([".git", "node_modules", "_work"]);
const MAX_FIELDS = 200;
const MAX_VALUE_CHARS = 2000;

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function isObj(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o);
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------- canonical JSON and receipt digest ----------

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return "null";
    if (value === undefined) return "null";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

function digestPayload(receipt) {
  const copy = {};
  for (const k of Object.keys(receipt)) {
    if (k === "receipt_digest") continue;
    // defineProperty keeps an own "__proto__" key, which plain assignment would drop (NGDA-02).
    Object.defineProperty(copy, k, { value: receipt[k], enumerable: true, writable: true, configurable: true });
  }
  return canonicalJson(copy);
}

function digestMatches(expected, actual) {
  if (typeof actual !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function computeReceiptDigest(receipt) {
  return "sha256:" + sha256Hex(digestPayload(receipt));
}

/** Verify a receipt offline. Returns { ok, expected, actual, reason }. */
export function verifyReceipt(receipt) {
  if (typeof receipt === "string") {
    try { receipt = JSON.parse(receipt); } catch { return { ok: false, reason: "Receipt is not valid JSON." }; }
  }
  if (!isObj(receipt)) return { ok: false, reason: "Receipt must be a JSON object." };
  if (Array.isArray(receipt.receipts)) {
    // A report is verified only through its inner receipt seals. A top-level receipt_digest
    // never replaces those checks, so adding one cannot launder a tampered report (NGDA-01).
    if (receipt.receipts.length === 0) return { ok: false, reason: "Report contains no receipts." };
    const results = receipt.receipts.map((r) => verifyReceipt(r));
    let ok = results.every((r) => r.ok);
    if (Object.hasOwn(receipt, "receipt_digest")) {
      const topOk = typeof receipt.receipt_digest === "string" && digestMatches(computeReceiptDigest(receipt), receipt.receipt_digest);
      if (!topOk) ok = false;
      return { ok, checked: results.length, results: results.map((r) => ({ ok: r.ok, reason: r.reason })), reason: ok ? "All " + results.length + " receipt digests match." : "At least one receipt digest does not match." };
    }
    return { ok, checked: results.length, results: results.map((r) => ({ ok: r.ok, reason: r.reason })), reason: ok ? "All " + results.length + " receipt digests match." : "At least one receipt digest does not match." };
  }
  if (typeof receipt.receipt_digest !== "string") return { ok: false, reason: "Receipt has no receipt_digest." };
  const expected = computeReceiptDigest(receipt);
  const actual = receipt.receipt_digest;
  const ok = digestMatches(expected, actual);
  return { ok, expected, actual, reason: ok ? "Digest matches." : "Digest does not match. The receipt was changed or is not canonical." };
}

// ---------- text helpers (linear) ----------

export function normalizeForMatch(s) {
  const t = collapseSpaces(String(s)).trim().toLowerCase();
  return t;
}

function numericKey(s) {
  // "$1,240.00" and "1240.00" compare equal. Returns null when the string is not a plain amount.
  let t = String(s).trim();
  let out = "";
  let digits = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c >= "0" && c <= "9") { out += c; digits++; }
    else if (c === "." ) out += c;
    else if (c === "," || c === "$" || c === " ") continue;
    else return null;
  }
  if (!digits) return null;
  const n = Number(out);
  return Number.isFinite(n) ? String(n) : null;
}

function containsText(hay, needle) {
  if (!needle) return false;
  return hay.includes(needle);
}

// ---------- deterministic offline label extraction ----------

function splitLabel(line) {
  const i = line.indexOf(":");
  if (i <= 0 || i > 40) return null;
  const label = line.slice(0, i).trim();
  const value = line.slice(i + 1).trim();
  if (!label || !value) return null;
  let letters = 0;
  for (const ch of label) {
    const c = ch.toLowerCase();
    if (c >= "a" && c <= "z") letters++;
    else if (ch === " " || ch === "/" || ch === "#" || ch === "." || ch === "&" || (ch >= "0" && ch <= "9")) continue;
    else return null;
  }
  if (letters < 2) return null;
  return { label, value };
}

export function extractFieldsOffline(doc) {
  const fields = [];
  for (const page of doc.pages) {
    for (const line of page.lines) {
      const s = splitLabel(line.text);
      if (!s) continue;
      fields.push({
        name: s.label,
        value: s.value,
        confidence: 0.9,
        page: page.page,
        source_snippet: line.text,
        bbox: line.bbox || null,
      });
      if (fields.length >= MAX_FIELDS) return fields;
    }
  }
  return fields;
}

// ---------- model output parsing ----------

function stripFences(text) {
  let t = String(text).trim();
  if (t.startsWith("```")) {
    const nl = t.indexOf("\n");
    if (nl >= 0) t = t.slice(nl + 1);
    const end = t.lastIndexOf("```");
    if (end >= 0) t = t.slice(0, end);
  }
  return t.trim();
}

export function parseModelFields(content) {
  const t = stripFences(content);
  let json;
  try {
    json = JSON.parse(t);
  } catch {
    // try to locate the outermost object or array
    const starts = [t.indexOf("{"), t.indexOf("[")].filter((i) => i >= 0);
    if (!starts.length) return { ok: false, fields: [], reason: "Model answer is not JSON." };
    const start = Math.min(...starts);
    const end = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (end <= start) return { ok: false, fields: [], reason: "Model answer is not JSON." };
    try { json = JSON.parse(t.slice(start, end + 1)); } catch { return { ok: false, fields: [], reason: "Model answer is not JSON." }; }
  }
  const arr = Array.isArray(json) ? json : isObj(json) && Array.isArray(json.fields) ? json.fields : null;
  if (!arr) return { ok: false, fields: [], reason: "Model JSON has no fields array." };
  const fields = [];
  for (const f of arr) {
    if (!isObj(f)) continue;
    const name = typeof f.name === "string" ? f.name : typeof f.field === "string" ? f.field : "";
    let value = f.value;
    if (typeof value === "number" && Number.isFinite(value)) value = String(value);
    if (typeof value !== "string") value = value === null || value === undefined ? "" : "";
    if (!name) continue;
    let conf = typeof f.confidence === "number" && Number.isFinite(f.confidence) ? f.confidence : 0.5;
    if (conf > 1 && conf <= 100) conf = conf / 100;
    if (conf < 0) conf = 0;
    if (conf > 1) conf = 1;
    fields.push({
      name: name.slice(0, 200),
      value: value.slice(0, MAX_VALUE_CHARS),
      confidence: Math.round(conf * 1000) / 1000,
      page: Number.isInteger(f.page) && f.page > 0 ? f.page : null,
      source_snippet: typeof f.source_snippet === "string" ? f.source_snippet.slice(0, MAX_VALUE_CHARS) : typeof f.snippet === "string" ? f.snippet.slice(0, MAX_VALUE_CHARS) : null,
      bbox: Array.isArray(f.bbox) && f.bbox.length === 4 && f.bbox.every((n) => typeof n === "number" && Number.isFinite(n)) ? f.bbox : null,
    });
    if (fields.length >= MAX_FIELDS) break;
  }
  return { ok: true, fields };
}

// ---------- grounding ----------

function findLine(doc, predicate, pageHint) {
  const pages = pageHint ? doc.pages.filter((p) => p.page === pageHint).concat(doc.pages.filter((p) => p.page !== pageHint)) : doc.pages;
  for (const p of pages) {
    for (const l of p.lines) {
      if (predicate(normalizeForMatch(l.text), l)) return { page: p, line: l };
    }
  }
  return null;
}

function isWordChar(c) {
  if (c === undefined) return false;
  return (c >= "a" && c <= "z") || (c >= "0" && c <= "9");
}

// Substring search that does not match inside a longer word or number, so "8" does not match "2028".
function containsBounded(hay, needle) {
  if (!needle) return false;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) return false;
    const before = i > 0 ? hay[i - 1] : undefined;
    const after = i + needle.length < hay.length ? hay[i + needle.length] : undefined;
    const leftOk = !isWordChar(needle[0]) || !isWordChar(before);
    const rightOk = !isWordChar(needle[needle.length - 1]) || !isWordChar(after);
    if (leftOk && rightOk) return true;
    from = i + 1;
  }
}

function valueInText(lineNorm, value) {
  const v = normalizeForMatch(value);
  if (!v) return false;
  if (containsBounded(lineNorm, v)) return true;
  const nk = numericKey(value);
  if (nk !== null) {
    // compare numeric tokens in the line
    let cur = "";
    const tokens = [];
    for (let i = 0; i <= lineNorm.length; i++) {
      const c = i < lineNorm.length ? lineNorm[i] : " ";
      if ((c >= "0" && c <= "9") || c === "." || c === "," || c === "$") cur += c;
      else { if (cur) tokens.push(cur); cur = ""; }
    }
    for (const t of tokens) if (numericKey(t) === nk) return true;
  }
  return false;
}

function bboxOverlap(a, b) {
  if (!a || !b) return null;
  const [ax, ay, aw, ah] = a;
  const [bx, by, bw, bh] = b;
  const ix = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const iy = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  const inter = ix * iy;
  const minArea = Math.min(aw * ah, bw * bh);
  if (minArea <= 0) return 0;
  return inter / minArea;
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

function escapeXml(s) {
  let out = "";
  for (const ch of String(s)) {
    if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else if (ch === "'") out += "&apos;";
    else if (ch.charCodeAt(0) < 32) out += " ";
    else out += ch;
  }
  return out;
}

export function buildCropSvg(page, bbox, verdict) {
  const W = 600;
  const H = Math.round(W * ((page && page.height) || 792) / ((page && page.width) || 612));
  const color = verdict === "VERIFIED" ? "#1a7f37" : verdict === "NEEDS_REVIEW" ? "#b58105" : "#b42318";
  let body = "";
  if (page) {
    // Draw only lines near the evidence box so crop cost stays bounded on long documents.
    const near = bbox ? bbox[1] : null;
    // Also cap the number of drawn lines, because a long text file packs many lines into a small vertical span.
    let drawn = 0;
    const candidates = [];
    for (const l of page.lines) {
      if (!l.bbox) continue;
      if (near !== null && Math.abs(l.bbox[1] - near) > 0.12) continue;
      candidates.push(l);
    }
    candidates.sort((a, b) => (near === null ? 0 : Math.abs(a.bbox[1] - near) - Math.abs(b.bbox[1] - near)));
    const chosen = new Set(candidates.slice(0, 14));
    for (const l of page.lines) {
      if (!chosen.has(l)) continue;
      drawn++;
      const [x, y] = l.bbox;
      body += '<text x="' + round4(x * W) + '" y="' + round4((y + l.bbox[3] * 0.8) * H) + '" font-size="9" font-family="monospace" fill="#333">' + escapeXml(l.text.slice(0, 120)) + "</text>";
    }
  }
  if (bbox) {
    const [x, y, w, h] = bbox;
    body = '<rect x="' + round4(x * W - 3) + '" y="' + round4(y * H - 3) + '" width="' + round4(w * W + 6) + '" height="' + round4(h * H + 6) + '" fill="' + color + '" fill-opacity="0.18" stroke="' + color + '" stroke-width="2"/>' + body;
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '"><rect width="100%" height="100%" fill="#fff"/>' + body + "</svg>";
}

/**
 * Ground one extracted field against the document text layer.
 * VERIFIED: value found in the source, snippet (if given) found and contains the value, page consistent, bbox (if given) overlaps the source line, confidence >= 0.6.
 * NEEDS_REVIEW: value found but evidence is weak, partial, or inconsistent.
 * UNGROUNDED: value not found anywhere in the source text, or the document has no text layer to check against.
 */
export function groundField(doc, f, index) {
  const hasText = doc.pages.some((p) => p.lines.length > 0);
  const valueNorm = normalizeForMatch(f.value);
  let verdict = "UNGROUNDED";
  let reason = "";
  let located = null;
  let bbox = null;
  let snippet = f.source_snippet || null;
  let pageNo = f.page || null;

  if (!valueNorm) {
    verdict = "UNGROUNDED";
    reason = "The extracted value is empty.";
  } else if (!hasText) {
    verdict = "NEEDS_REVIEW";
    reason = "The document has no text layer to check against, so a person must review this field.";
  } else {
    located = findLine(doc, (ln) => valueInText(ln, f.value), f.page);
    if (!located) {
      verdict = "UNGROUNDED";
      reason = "The extracted value does not appear in the document text.";
    } else {
      const issues = [];
      if (f.page && f.page !== located.page.page) issues.push("model page " + f.page + " differs from source page " + located.page.page);
      if (snippet) {
        const sn = normalizeForMatch(snippet);
        const snLoc = findLine(doc, (ln) => containsBounded(ln, sn), f.page);
        if (!snLoc) issues.push("source snippet was not found in the document");
        else if (!valueInText(sn, f.value)) issues.push("source snippet does not contain the value");
      } else {
        snippet = located.line.text;
      }
      if (f.bbox && located.line.bbox) {
        const ov = bboxOverlap(f.bbox, located.line.bbox);
        if (ov !== null && ov < 0.3) issues.push("model bounding box does not overlap the source line");
      }
      if (f.confidence < 0.6) issues.push("model confidence is below 0.6");
      pageNo = located.page.page;
      bbox = located.line.bbox || f.bbox || null;
      if (!snippet) snippet = located.line.text;
      if (issues.length) {
        verdict = "NEEDS_REVIEW";
        reason = "Value found in the source, but " + issues.join("; ") + ".";
      } else {
        verdict = "VERIFIED";
        reason = "Value found in the source text at the cited line.";
      }
    }
  }
  const page = doc.pages.find((p) => p.page === pageNo) || located?.page || null;
  const pixelBox = bbox && page ? [Math.round(bbox[0] * page.width), Math.round(bbox[1] * page.height), Math.round(bbox[2] * page.width), Math.round(bbox[3] * page.height)] : null;
  const svg = buildCropSvg(page, bbox, verdict);
  return {
    id: "field-" + (index + 1),
    name: f.name,
    value: f.value,
    confidence: f.confidence,
    page: pageNo,
    bbox: bbox ? bbox.map(round4) : null,
    model_bbox: f.bbox ? f.bbox.map(round4) : null,
    evidence_crop: {
      kind: "svg",
      ref: "crop-" + (index + 1),
      pixel_box: pixelBox,
      svg_sha256: sha256Hex(svg),
      svg,
    },
    source_snippet: snippet,
    verdict,
    verdict_reason: reason,
  };
}

// ---------- input walking ----------

function relOf(root, full) {
  const rel = path.relative(root, full);
  return rel === "" ? "." : rel;
}

function isOutside(rel) {
  return rel === ".." || rel.startsWith(".." + path.sep) || rel.startsWith("../") || path.isAbsolute(rel);
}

function listInputs(root, skipped, state) {
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop();
    if (depth > MAX_DEPTH) {
      skipped.push({ path: relOf(root, dir), reason: "depth limit" });
      state.complete = false;
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push({ path: relOf(root, dir), reason: "unreadable directory" });
      state.complete = false;
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const subdirs = [];
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (isOutside(path.relative(root, full))) continue;
      let st;
      try { st = fs.lstatSync(full); } catch {
        skipped.push({ path: relOf(root, full), reason: "unreadable" });
        state.complete = false;
        continue;
      }
      if (st.isSymbolicLink()) { skipped.push({ path: relOf(root, full), reason: "symlink skipped" }); continue; }
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        subdirs.push(full);
        continue;
      }
      if (!st.isFile()) continue;
      if (isSidecarName(ent.name)) continue;
      if (!SUPPORTED_EXT.has(path.extname(ent.name).toLowerCase())) continue;
      if (files.length >= MAX_FILES) {
        skipped.push({ path: relOf(root, full), reason: "file limit" });
        state.complete = false;
        return files;
      }
      files.push(full);
    }
    for (let i = subdirs.length - 1; i >= 0; i--) stack.push({ dir: subdirs[i], depth: depth + 1 });
  }
  return files;
}

// ---------- extraction orchestration ----------

export const EXTRACTION_PROMPT = [
  "You read business documents and extract fields.",
  "Return strict JSON only, with this shape:",
  '{"fields":[{"name":"Invoice Number","value":"INV-1001","confidence":0.95,"page":1,"source_snippet":"Invoice Number: INV-1001","bbox":[0.1,0.1,0.4,0.03]}]}',
  "Copy each value exactly as printed. source_snippet is the exact line of text that contains the value.",
  "bbox is the normalized box [x, y, w, h] of that line, each value between 0 and 1, with y measured from the top.",
  "Do not guess a value that is not printed in the document.",
].join("\n");

function buildMessages(doc) {
  const content = [{ type: "text", text: EXTRACTION_PROMPT }];
  if (doc.kind === "image" && doc.image) {
    content.push({ type: "image_url", image_url: { url: "data:" + doc.image.mime + ";base64," + doc.image.base64 } });
    const layer = doc.pages.flatMap((p) => p.lines.map((l) => "page " + p.page + ": " + l.text));
    if (layer.length) content.push({ type: "text", text: "Text layer sidecar:\n" + layer.join("\n") });
  } else {
    const text = doc.pages.map((p) => "--- page " + p.page + " ---\n" + p.lines.map((l) => l.text).join("\n")).join("\n");
    content.push({ type: "text", text: "Document text:\n" + text.slice(0, 60000) });
  }
  return [{ role: "user", content }];
}

function replayToFields(replayBody) {
  // A replay file stores a recorded chat completion response body, or a direct { fields: [...] }.
  if (isObj(replayBody) && Array.isArray(replayBody.fields)) {
    return { status: "OK", parsed: parseModelFields(JSON.stringify({ fields: replayBody.fields })), attempts: [] };
  }
  const c = classifyCompletion(replayBody);
  if (c.status !== "OK") return { status: c.status, parsed: { ok: false, fields: [] }, attempts: [{ attempt: 1, status: c.status, finish_reason: c.finish_reason }] };
  return { status: "OK", parsed: parseModelFields(c.content), attempts: [{ attempt: 1, status: "OK", finish_reason: c.finish_reason }] };
}

function summarize(fields) {
  const s = { total: fields.length, verified: 0, needs_review: 0, ungrounded: 0 };
  for (const f of fields) {
    if (f.verdict === "VERIFIED") s.verified++;
    else if (f.verdict === "NEEDS_REVIEW") s.needs_review++;
    else s.ungrounded++;
  }
  return s;
}

/**
 * Process one document file. options:
 *   mode: "offline" (default) or "live"
 *   client: a Nebius client for live mode
 */
// Sidecar skips are kept off the receipt so the sealed receipt shape does not change.
const sidecarSkipMap = new WeakMap();

export async function processDocument(filePath, options) {
  const opts = normalizeOptions(options);
  const started = nowMs();
  const doc = loadDocument(filePath);
  const sidecarSkips = Array.isArray(doc.sidecar_skips) ? [...doc.sidecar_skips] : [];
  const diagnostics = [];
  let mode = opts.mode === "live" ? "live" : "offline";
  let model = DEFAULT_MODEL;
  let rawFields = [];
  let extractionStatus = "OK";
  let attempts = [];
  let source = "";

  if (mode === "live") {
    if (!opts.client) throw new InputError("NO_CLIENT", "Live mode needs a Nebius client.");
    model = opts.client.model;
    const r = await opts.client.chat(buildMessages(doc), { maxTokens: opts.maxTokens });
    attempts = r.attempts;
    extractionStatus = r.status;
    source = "live:" + r.model;
    for (const d of r.diagnostics) diagnostics.push(d);
    if (r.ok) {
      const parsed = parseModelFields(r.content);
      if (!parsed.ok) {
        extractionStatus = "INVALID_MODEL_JSON";
        diagnostics.push({ status: "INVALID_MODEL_JSON", detail: parsed.reason });
      }
      rawFields = parsed.fields;
    } else if (r.status === "TRUNCATED_OUTPUT" && r.content) {
      const parsed = parseModelFields(r.content);
      rawFields = parsed.ok ? parsed.fields : [];
      diagnostics.push({ status: "TRUNCATED_OUTPUT", detail: "Partial answer kept for review only." });
    } else {
      diagnostics.push({ status: r.status, detail: "No usable model answer. Falling back to offline label extraction, and every field is marked for review." });
    }
    if (!r.ok && rawFields.length === 0) {
      rawFields = extractFieldsOffline(doc).map((f) => ({ ...f, confidence: Math.min(f.confidence, 0.5) }));
      source = "offline-fallback-after-" + r.status;
    }
  } else {
    let replay = opts.useReplay === false ? null : loadReplay(filePath);
    if (replay && Array.isArray(replay.sidecar_skips)) sidecarSkips.push(...replay.sidecar_skips);
    if (replay && replay.skipped) {
      diagnostics.push({ status: "SIDECAR_SKIPPED", detail: "Replay sidecar was skipped because it is not a regular file within the size limit." });
      replay = null;
    }
    if (replay) {
      const rr = replayToFields(replay.body);
      attempts = rr.attempts;
      extractionStatus = rr.status;
      source = "offline-replay:" + path.basename(replay.path);
      if (rr.status === "OK") {
        if (!rr.parsed.ok) {
          extractionStatus = "INVALID_MODEL_JSON";
          diagnostics.push({ status: "INVALID_MODEL_JSON", detail: rr.parsed.reason });
        }
        rawFields = rr.parsed.fields;
      } else {
        diagnostics.push({ status: rr.status, detail: "Recorded model reply had no usable answer. Falling back to offline label extraction, and every field is marked for review." });
        rawFields = extractFieldsOffline(doc).map((f) => ({ ...f, confidence: Math.min(f.confidence, 0.5) }));
        source = "offline-fallback-after-" + rr.status;
      }
    } else {
      rawFields = extractFieldsOffline(doc);
      source = "offline-rules";
    }
  }

  const fields = rawFields.map((f, i) => groundField(doc, f, i));
  if (extractionStatus !== "OK") {
    for (const f of fields) {
      if (f.verdict === "VERIFIED") {
        f.verdict = "NEEDS_REVIEW";
        f.verdict_reason = "Found in the source, but the model reply status was " + extractionStatus + ", so a person should confirm it.";
      }
    }
  }
  if (fields.length === 0 && extractionStatus === "OK") {
    diagnostics.push({ status: "NO_FIELDS", detail: "No fields were extracted." });
  }
  const receipt = {
    schema: RECEIPT_SCHEMA,
    tool: { name: "nebius-grounded-doc-agent", version: VERSION },
    document: {
      name: doc.name,
      kind: doc.kind,
      sha256: sha256Hex(fs.readFileSync(filePath).toString("latin1")),
      pages: doc.pages.map((p) => ({ page: p.page, width: p.width, height: p.height, lines: p.lines.map((l) => ({ text: l.text, bbox: l.bbox })) })),
    },
    extraction: { mode, source, model, status: extractionStatus, attempts, hosting: "Nebius Token Factory" },
    diagnostics,
    fields,
    summary: summarize(fields),
  };
  receipt.receipt_digest = computeReceiptDigest(receipt);
  if (sidecarSkips.length) sidecarSkipMap.set(receipt, sidecarSkips);
  return receipt;
}

const FAIL_RANK = { never: 0, ungrounded: 1, "needs-review": 2 };

export function exitCodeFor(receipts, failOn, complete) {
  const level = typeof failOn === "string" && Object.hasOwn(FAIL_RANK, failOn) ? failOn : "needs-review";
  const threshold = FAIL_RANK[level];
  if (threshold === 0) return 0;
  for (const r of receipts) {
    if (r.summary.ungrounded > 0 && threshold >= 1) return 1;
    if (r.summary.needs_review > 0 && threshold >= 2) return 1;
    if (r.fields.length === 0) return 1;
    if (r.extraction && r.extraction.status !== "OK") return 1;
  }
  return 0;
}

/**
 * Process a file or directory. Returns a report with exit_code.
 * options: mode, failOn, client, maxTokens, useReplay
 */
export async function processPath(inputPath, options) {
  const started = nowMs();
  const opts = normalizeOptions(options);
  const failOn = typeof opts.failOn === "string" && Object.hasOwn(FAIL_RANK, opts.failOn) ? opts.failOn : "needs-review";
  const skipped = [];
  const state = { complete: true };
  const errors = [];
  const fail = (message) => ({
    ok: false,
    exit_code: 2,
    error: message,
    input: typeof inputPath === "string" ? inputPath : "",
    receipts: [],
    skipped,
    summary: { documents: 0, complete: false, elapsed_ms: nowMs() - started },
  });
  if (typeof inputPath !== "string" || inputPath.length === 0) return fail("Input path is required.");
  if (typeof opts.failOn === "string" && !Object.hasOwn(FAIL_RANK, opts.failOn)) return fail("Unknown failOn value.");
  let st;
  try {
    st = fs.statSync(inputPath);
  } catch (err) {
    return fail(err && err.code === "ENOENT" ? "Input path does not exist." : "Input path cannot be read.");
  }
  let files = [];
  if (st.isDirectory()) {
    try {
      fs.readdirSync(inputPath);
    } catch {
      return fail("Input directory cannot be read.");
    }
    try {
      fs.accessSync(inputPath, fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      return fail("Input directory cannot be read.");
    }
    files = listInputs(inputPath, skipped, state);
  } else if (st.isFile()) {
    try {
      fs.accessSync(inputPath, fs.constants.R_OK);
      const fd = fs.openSync(inputPath, "r");
      fs.closeSync(fd);
    } catch {
      return fail("Input file cannot be read.");
    }
    files = [inputPath];
  } else {
    return fail("Input path is not a file or directory.");
  }

  const receipts = [];
  for (const f of files) {
    const rel = st.isDirectory() ? relOf(inputPath, f) : path.basename(f);
    try {
      fs.accessSync(f, fs.constants.R_OK);
      const receipt = await processDocument(f, opts);
      receipts.push(receipt);
      for (const s of sidecarSkipMap.get(receipt) || []) {
        const dir = path.dirname(rel);
        skipped.push({ path: dir === "." ? s.name : path.join(dir, s.name), reason: s.reason });
        state.complete = false;
      }
    } catch (err) {
      if (err instanceof InputError) {
        errors.push({ path: rel, code: err.code, message: err.message });
      } else {
        skipped.push({ path: rel, reason: "unreadable" });
        state.complete = false;
      }
    }
  }
  if (st.isFile() && receipts.length === 0) {
    const e = errors[0];
    return { ...fail(e ? e.message : "Input file cannot be read."), errors };
  }
  let exit = exitCodeFor(receipts, failOn, state.complete);
  if (errors.length && exit === 0) exit = 1;
  if (st.isDirectory() && files.length === 0 && exit === 0) exit = state.complete ? 0 : 1;
  // A partial scan (unreadable file, folder, or sidecar) never reports success (NGDA-03, NGDA-04).
  if (!state.complete && exit === 0) exit = 1;
  const totals = { documents: receipts.length, fields: 0, verified: 0, needs_review: 0, ungrounded: 0 };
  for (const r of receipts) {
    totals.fields += r.summary.total;
    totals.verified += r.summary.verified;
    totals.needs_review += r.summary.needs_review;
    totals.ungrounded += r.summary.ungrounded;
  }
  return {
    ok: exit === 0,
    exit_code: exit,
    input: inputPath,
    mode: opts.mode === "live" ? "live" : "offline",
    fail_on: failOn,
    receipts,
    errors,
    skipped,
    summary: { ...totals, complete: state.complete, elapsed_ms: nowMs() - started },
  };
}

// ---------- human output ----------

export function escapeHuman(value) {
  const s = String(value);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 9) { out += "\\t"; continue; }
    if (c === 10) { out += "\\n"; continue; }
    if (c === 13) { out += "\\r"; continue; }
    if (c < 32 || c === 127 || (c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
      out += "\\x" + c.toString(16).padStart(2, "0");
      continue;
    }
    // Bidi marks and overrides can visually reorder text (NGDA-07).
    if (c === 0x061c || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) {
      out += "\\u" + c.toString(16).padStart(4, "0");
      continue;
    }
    out += s[i];
  }
  return out;
}

export function formatHuman(report) {
  const lines = [];
  if (report.exit_code === 2 && report.error) {
    lines.push("error: " + escapeHuman(report.error));
    return lines.join("\n") + "\n";
  }
  lines.push("nebius-grounded-doc-agent " + VERSION);
  lines.push("input: " + escapeHuman(report.input));
  lines.push("mode: " + escapeHuman(report.mode));
  for (const r of report.receipts) {
    lines.push("");
    lines.push("document: " + escapeHuman(r.document.name) + " (" + escapeHuman(r.document.kind) + ")");
    lines.push("extraction: " + escapeHuman(r.extraction.source) + ", model " + escapeHuman(r.extraction.model) + ", status " + escapeHuman(r.extraction.status));
    for (const d of r.diagnostics) lines.push("diagnostic: " + escapeHuman(d.status) + (d.detail ? " " + escapeHuman(d.detail) : ""));
    for (const f of r.fields) {
      lines.push("  [" + f.verdict + "] " + escapeHuman(f.name) + " = " + escapeHuman(f.value) + " (page " + (f.page ?? "?") + ", confidence " + f.confidence + ")");
      lines.push("      source: " + escapeHuman(f.source_snippet ?? ""));
    }
    lines.push("summary: " + r.summary.verified + " verified, " + r.summary.needs_review + " needs review, " + r.summary.ungrounded + " ungrounded");
    lines.push("receipt_digest: " + r.receipt_digest);
  }
  for (const e of report.errors) lines.push("input error: " + escapeHuman(e.path) + " " + escapeHuman(e.message));
  for (const s of report.skipped) lines.push("skipped: " + escapeHuman(s.path) + " " + escapeHuman(s.reason));
  const s = report.summary;
  lines.push("");
  lines.push("total: " + s.documents + " documents, " + s.fields + " fields, " + s.verified + " verified, " + s.needs_review + " needs review, " + s.ungrounded + " ungrounded, complete " + s.complete);
  lines.push("elapsed_ms: " + s.elapsed_ms);
  lines.push("exit_code: " + report.exit_code);
  return lines.join("\n") + "\n";
}

export { createNebiusClient, NebiusClientError };
