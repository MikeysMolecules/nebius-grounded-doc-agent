#!/usr/bin/env node
// nebius-grounded-doc-agent CLI.
// Exit codes: 0 clean or verified, 1 ungrounded or needs review findings at or above failOn, 2 invalid arguments or unreadable input.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processPath, formatHuman, verifyReceipt, escapeHuman, VERSION } from "../src/receipt-engine.mjs";
import { createNebiusClient, DEFAULT_MODEL, NebiusClientError } from "../src/nebius-client.mjs";

const USAGE = [
  "nebius-grounded-doc-agent " + VERSION,
  "",
  "Usage:",
  "  nebius-grounded-doc-agent demo [--json]",
  "  nebius-grounded-doc-agent extract <file-or-directory> [--mode offline|live] [--json] [--out <file>] [--fail-on needs-review|ungrounded|never]",
  "  nebius-grounded-doc-agent verify <receipt.json> [--json]",
  "",
  "Exit codes: 0 clean or verified, 1 findings at or above failOn, 2 invalid arguments or unreadable input.",
].join("\n");

// Escape DEL, C1, bidi, and line or paragraph separators as \uXXXX so JSON printed to a
// terminal cannot carry raw control or reordering characters (NGDA-08). JSON.parse restores them.
function escapeJsonText(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x7f || (c >= 0x80 && c <= 0x9f) || c === 0x061c || (c >= 0x2028 && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) {
      out += "\\u" + c.toString(16).padStart(4, "0");
    } else out += text[i];
  }
  return out;
}

// Set the exit code and return instead of calling process.exit, so piped stdout is flushed fully (NGDA-06).
function fail(msg, json) {
  if (json) process.stdout.write(escapeJsonText(JSON.stringify({ ok: false, exit_code: 2, error: msg })) + "\n");
  else process.stderr.write("error: " + escapeHuman(msg) + "\n");
  process.exitCode = 2;
}

function parseArgs(argv) {
  const out = { _: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version") out.version = true;
    else if (a === "--mode" || a === "--out" || a === "--fail-on" || a === "--base-url" || a === "--model") {
      const v = argv[++i];
      if (v === undefined) return { error: "Missing value for " + a };
      out[a.slice(2).replace("-", "_")] = v;
    } else if (a === "--allow-loopback") out.allow_loopback = true;
    else if (a.startsWith("--")) return { error: "Unknown option " + a };
    else out._.push(a);
  }
  return out;
}

function stripElapsed(report) {
  // Keep output stable for hashing while still reporting runtime separately.
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) { fail(args.error, process.argv.includes("--json")); return; }
  if (args.help) { process.stdout.write(USAGE + "\n"); process.exitCode = 0; return; }
  if (args.version) { process.stdout.write(VERSION + "\n"); process.exitCode = 0; return; }
  const cmd = args._[0];
  if (!cmd) { fail("No command given. Use demo, extract, or verify.", args.json); return; }

  if (cmd === "verify") {
    const file = args._[1];
    if (!file || args._.length > 2) { fail("verify needs exactly one receipt file.", args.json); return; }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      { fail("Receipt file cannot be read.", args.json); return; }
    }
    const res = verifyReceipt(text);
    if (args.json) process.stdout.write(escapeJsonText(JSON.stringify({ ...res, exit_code: res.ok ? 0 : 1 })) + "\n");
    else process.stdout.write((res.ok ? "VALID: " : "INVALID: ") + res.reason + "\n");
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  let input;
  if (cmd === "demo") {
    if (args._.length > 1) { fail("demo takes no input path.", args.json); return; }
    input = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
  } else if (cmd === "extract") {
    input = args._[1];
    if (!input || args._.length > 2) { fail("extract needs exactly one file or directory.", args.json); return; }
  } else {
    { fail("Unknown command " + cmd, args.json); return; }
  }

  const mode = args.mode === undefined ? "offline" : args.mode;
  if (mode !== "offline" && mode !== "live") { fail("Mode must be offline or live.", args.json); return; }
  if (cmd === "demo" && mode === "live") { fail("demo always runs offline.", args.json); return; }
  const failOn = args.fail_on === undefined ? "needs-review" : args.fail_on;
  if (!["needs-review", "ungrounded", "never"].includes(failOn)) { fail("fail-on must be needs-review, ungrounded, or never.", args.json); return; }

  const opts = { mode, failOn };
  if (mode === "live") {
    const key = process.env.NEBIUS_API_KEY || "";
    if (!key && !args.allow_loopback) { fail("Live mode needs NEBIUS_API_KEY. Use offline mode without a key.", args.json); return; }
    try {
      opts.client = createNebiusClient({
        apiKey: key,
        baseUrl: args.base_url,
        model: args.model || DEFAULT_MODEL,
        allowLoopback: args.allow_loopback === true,
      });
    } catch (err) {
      { fail(err instanceof NebiusClientError ? err.message : "Could not create the Nebius client.", args.json); return; }
    }
  }

  const report = await processPath(input, opts);
  const text = args.json ? escapeJsonText(JSON.stringify(stripElapsed(report), null, 2)) + "\n" : formatHuman(report);
  if (args.out) {
    try {
      fs.writeFileSync(args.out, args.json ? text : JSON.stringify(report, null, 2) + "\n");
    } catch {
      { fail("Output file cannot be written.", args.json); return; }
    }
  }
  process.stdout.write(text);
  process.exitCode = report.exit_code;
}

main().catch((err) => {
  process.stderr.write("error: " + escapeHuman(err && err.message ? err.message : "unexpected failure") + "\n");
  process.exitCode = 2;
});
