// Direct Nebius Token Factory client. Zero runtime dependencies.
// Calls https://api.tokenfactory.nebius.com/v1/ directly. No third party proxy or router.
import dns from "node:dns";

export const DEFAULT_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";
export const DEFAULT_MODEL = "nvidia/Nemotron-3.5-Super-VL";
export const ALLOWED_HOST = "api.tokenfactory.nebius.com";

const MAX_RESPONSE_BYTES = 8_000_000;
const MAX_URL_LENGTH = 2048;

export class NebiusClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "NebiusClientError";
    this.code = code;
  }
}

function isOptionsObject(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o);
}

export function normalizeOptions(options) {
  return isOptionsObject(options) ? options : {};
}

// Parse a dotted IPv4 literal, including short and numeric forms the URL parser already normalized.
function parseIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (p.length === 0 || p.length > 3) return null;
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      if (c < 48 || c > 57) return null;
    }
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function ipv4IsPrivateOrSpecial(o) {
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function stripBrackets(host) {
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return host;
}

export function isLoopbackHost(hostname) {
  const h = stripBrackets(String(hostname).toLowerCase());
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  const v4 = parseIpv4(h);
  if (v4 && v4[0] === 127) return true;
  if (h.startsWith("::ffff:")) {
    const mapped = parseIpv4(h.slice(7));
    if (mapped && mapped[0] === 127) return true;
  }
  return false;
}

export function isPrivateOrSpecialAddress(address) {
  const h = stripBrackets(String(address).toLowerCase());
  const v4 = parseIpv4(h);
  if (v4) return ipv4IsPrivateOrSpecial(v4);
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    if (h.startsWith("fc") || h.startsWith("fd")) return true; // unique local fc00::/7
    if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true; // link local
    if (h.startsWith("::ffff:")) {
      const mapped = parseIpv4(h.slice(7));
      if (mapped) return ipv4IsPrivateOrSpecial(mapped);
    }
    return false;
  }
  return false;
}

function isIpLiteral(hostname) {
  const h = stripBrackets(hostname);
  return parseIpv4(h) !== null || h.includes(":");
}

/**
 * Strict SSRF guard for the API base URL.
 * Allowed: https://api.tokenfactory.nebius.com with a path under /v1/.
 * Loopback (localhost, 127.0.0.0/8, ::1) is allowed only when options.allowLoopback === true, for local mock tests.
 */
export function assertAllowedBaseUrl(baseUrl, options) {
  const opts = normalizeOptions(options);
  if (typeof baseUrl !== "string" || baseUrl.length === 0 || baseUrl.length > MAX_URL_LENGTH) {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL must be a nonempty string of reasonable length.");
  }
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL is not a valid URL.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL must not contain credentials.");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL must not contain a query or fragment.");
  }
  const host = url.hostname.toLowerCase();
  const loopback = isLoopbackHost(host);
  if (loopback) {
    if (opts.allowLoopback !== true) {
      throw new NebiusClientError("SSRF_BLOCKED", "Loopback base URL refused. Pass allowLoopback only for local mock tests.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new NebiusClientError("SSRF_BLOCKED", "Loopback base URL must use http or https.");
    }
    return { url, loopback: true };
  }
  if (url.protocol !== "https:") {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL must use https.");
  }
  if (isIpLiteral(host)) {
    throw new NebiusClientError("SSRF_BLOCKED", "IP literal base URLs are refused, including private and metadata addresses.");
  }
  if (host !== ALLOWED_HOST) {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL host is not the Nebius Token Factory API host.");
  }
  if (url.port !== "" && url.port !== "443") {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL must use port 443.");
  }
  const p = url.pathname;
  if (!(p === "/v1" || p === "/v1/" || p.startsWith("/v1/"))) {
    throw new NebiusClientError("SSRF_BLOCKED", "Base URL path must be under /v1/.");
  }
  return { url, loopback: false };
}

async function assertPublicResolution(hostname, lookup) {
  const fn = typeof lookup === "function" ? lookup : (h) => dns.promises.lookup(h, { all: true });
  let addrs;
  try {
    addrs = await fn(hostname);
  } catch {
    throw new NebiusClientError("DNS_FAILED", "Could not resolve the Token Factory host.");
  }
  const list = Array.isArray(addrs) ? addrs : [addrs];
  for (const a of list) {
    const addr = typeof a === "string" ? a : a && a.address;
    if (!addr || isPrivateOrSpecialAddress(addr) || isLoopbackHost(addr)) {
      throw new NebiusClientError("SSRF_BLOCKED", "Token Factory host resolved to a private or special address.");
    }
  }
}

function chatCompletionsUrl(base) {
  const u = new URL(base.toString());
  let p = u.pathname;
  if (!p.endsWith("/")) p += "/";
  u.pathname = p + "chat/completions";
  return u.toString();
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") out += part;
      else if (part && typeof part === "object" && typeof part.text === "string") out += part.text;
    }
    return out;
  }
  return "";
}

function nonempty(v) {
  return typeof v === "string" && v.trim() !== "";
}

/**
 * Classify a chat completion body. Handles Nebius cookbook issue 74:
 * HTTP 200 with content null or empty, where the partial reasoning text sits under
 * "reasoning" (or "reasoning_content"), often with finish_reason "length".
 */
export function classifyCompletion(body) {
  if (!isOptionsObject(body)) return { status: "MALFORMED_RESPONSE", content: "", reasoning: "", finish_reason: null };
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const choice = choices.length > 0 && isOptionsObject(choices[0]) ? choices[0] : null;
  if (!choice) return { status: "MALFORMED_RESPONSE", content: "", reasoning: "", finish_reason: null };
  const msg = isOptionsObject(choice.message) ? choice.message : {};
  const content = textOfContent(msg.content);
  let reasoning = "";
  if (nonempty(msg.reasoning_content)) reasoning = msg.reasoning_content;
  else if (nonempty(msg.reasoning)) reasoning = msg.reasoning;
  const finish = typeof choice.finish_reason === "string" ? choice.finish_reason : null;
  const refusal = nonempty(msg.refusal);
  if (refusal) return { status: "REFUSAL", content: "", reasoning, finish_reason: finish };
  if (content.trim() === "") {
    if (finish === "length" || reasoning !== "") {
      return { status: "TRUNCATED_REASONING", content: "", reasoning, finish_reason: finish };
    }
    return { status: "EMPTY_CONTENT", content: "", reasoning, finish_reason: finish };
  }
  if (finish === "length") {
    return { status: "TRUNCATED_OUTPUT", content, reasoning, finish_reason: finish };
  }
  return { status: "OK", content, reasoning, finish_reason: finish };
}

async function readBounded(res) {
  const len = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(len) && len > MAX_RESPONSE_BYTES) {
    throw new NebiusClientError("RESPONSE_TOO_LARGE", "Response is larger than the allowed limit.");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      try { await reader.cancel(); } catch {}
      throw new NebiusClientError("RESPONSE_TOO_LARGE", "Response is larger than the allowed limit.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

/**
 * Create a client. options:
 *   apiKey, baseUrl, model, allowLoopback, maxRetries (0 to 3, default 2),
 *   maxTokens (default 4096), timeoutMs (default 60000), fetchImpl, lookup
 */
export function createNebiusClient(options) {
  const opts = normalizeOptions(options);
  const baseUrl = typeof opts.baseUrl === "string" ? opts.baseUrl : DEFAULT_BASE_URL;
  const checked = assertAllowedBaseUrl(baseUrl, { allowLoopback: opts.allowLoopback === true });
  const model = typeof opts.model === "string" && opts.model.length > 0 && opts.model.length < 200 ? opts.model : DEFAULT_MODEL;
  const apiKey = typeof opts.apiKey === "string" ? opts.apiKey : "";
  let maxRetries = Number.isInteger(opts.maxRetries) ? opts.maxRetries : 2;
  if (maxRetries < 0) maxRetries = 0;
  if (maxRetries > 3) maxRetries = 3;
  let maxTokens = Number.isInteger(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : 4096;
  if (maxTokens > 32768) maxTokens = 32768;
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.min(opts.timeoutMs, 300000) : 60000;
  const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : globalThis.fetch;
  const endpoint = chatCompletionsUrl(checked.url);

  async function postOnce(payload) {
    if (!checked.loopback) {
      try {
        await assertPublicResolution(checked.url.hostname, opts.lookup);
      } catch (err) {
        return { kind: "network", error: err && err.code ? err.code : "DNS_FAILED", latency_ms: 0 };
      }
    }
    const started = nowMs();
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err && err.name ? String(err.name) : "";
      return { kind: "network", error: name === "TimeoutError" || name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR", latency_ms: nowMs() - started };
    }
    if (res.status >= 300 && res.status < 400) {
      return { kind: "http", status: res.status, error: "REDIRECT_REFUSED", latency_ms: nowMs() - started };
    }
    let text = "";
    try {
      text = await readBounded(res);
    } catch (err) {
      return { kind: "http", status: res.status, error: err && err.code ? err.code : "READ_FAILED", latency_ms: nowMs() - started };
    }
    return { kind: "response", status: res.status, text, latency_ms: nowMs() - started };
  }

  /**
   * Run a chat completion with bounded retries.
   * Returns { ok, status, content, attempts, diagnostics, usage, model }.
   * status is one of OK, TRUNCATED_REASONING, EMPTY_CONTENT, TRUNCATED_OUTPUT, REFUSAL,
   * MALFORMED_RESPONSE, INVALID_JSON_BODY, HTTP_ERROR, RATE_LIMITED, OVERLOADED, AUTH_ERROR,
   * REDIRECT_REFUSED, TIMEOUT, NETWORK_ERROR, NO_API_KEY.
   */
  async function chat(messages, callOptions) {
    const co = normalizeOptions(callOptions);
    const diagnostics = [];
    if (apiKey === "" && !checked.loopback) {
      return { ok: false, status: "NO_API_KEY", content: "", attempts: [], diagnostics: [{ attempt: 0, status: "NO_API_KEY" }], model };
    }
    let tokens = Number.isInteger(co.maxTokens) && co.maxTokens > 0 ? Math.min(co.maxTokens, 32768) : maxTokens;
    const attempts = [];
    let last = { status: "NETWORK_ERROR", content: "" };
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const payload = {
        model,
        messages,
        max_tokens: tokens,
        temperature: typeof co.temperature === "number" ? co.temperature : 0,
      };
      if (co.responseFormat && isOptionsObject(co.responseFormat)) payload.response_format = co.responseFormat;
      const r = await postOnce(payload);
      if (r.kind !== "response") {
        last = { status: r.error || "NETWORK_ERROR", content: "" };
        attempts.push({ attempt: attempt + 1, status: last.status, http_status: r.status ?? null, max_tokens: tokens, latency_ms: r.latency_ms });
        if (last.status === "REDIRECT_REFUSED" || last.status === "RESPONSE_TOO_LARGE") break;
        continue;
      }
      if (r.status !== 200) {
        let st = "HTTP_ERROR";
        if (r.status === 429) st = "RATE_LIMITED";
        else if (r.status === 529 || r.status === 503) st = "OVERLOADED";
        else if (r.status === 401 || r.status === 403) st = "AUTH_ERROR";
        last = { status: st, content: "" };
        attempts.push({ attempt: attempt + 1, status: st, http_status: r.status, max_tokens: tokens, latency_ms: r.latency_ms });
        if (st === "AUTH_ERROR" || (r.status >= 400 && r.status < 429)) break;
        continue;
      }
      let body = null;
      try {
        body = JSON.parse(r.text);
      } catch {
        body = null;
      }
      if (body === null) {
        last = { status: "INVALID_JSON_BODY", content: "" };
        attempts.push({ attempt: attempt + 1, status: last.status, http_status: 200, max_tokens: tokens, latency_ms: r.latency_ms });
        continue;
      }
      const c = classifyCompletion(body);
      attempts.push({
        attempt: attempt + 1,
        status: c.status,
        http_status: 200,
        finish_reason: c.finish_reason,
        content_chars: c.content.length,
        reasoning_chars: c.reasoning.length,
        max_tokens: tokens,
        latency_ms: r.latency_ms,
      });
      last = { status: c.status, content: c.content, usage: isOptionsObject(body.usage) ? body.usage : null, body };
      if (c.status === "OK") {
        return { ok: true, status: "OK", content: c.content, attempts, diagnostics, usage: last.usage, model };
      }
      if (c.status === "REFUSAL") break;
      if (c.status === "TRUNCATED_REASONING" || c.status === "TRUNCATED_OUTPUT") {
        diagnostics.push({ attempt: attempt + 1, status: c.status, action: "retry with a larger max_tokens budget" });
        tokens = Math.min(tokens * 2, 32768);
      } else {
        diagnostics.push({ attempt: attempt + 1, status: c.status, action: "retry" });
      }
    }
    return {
      ok: false,
      status: last.status,
      content: last.status === "TRUNCATED_OUTPUT" ? last.content : "",
      attempts,
      diagnostics,
      usage: last.usage || null,
      model,
    };
  }

  return { chat, endpoint, model, baseUrl: checked.url.toString(), loopback: checked.loopback };
}
