// Builds demo/index.html by embedding offline receipts into demo/viewer.template.html.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "bin", "nebius-grounded-doc-agent.mjs");
function run(args) {
  const r = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8", cwd: root });
  if (r.status === 2) throw new Error("CLI failed: " + r.stderr);
  return JSON.parse(r.stdout);
}
const receipts = [];
receipts.push(...run(["demo"]).receipts);
for (const c of ["test/cases/flawed_invoice.pdf", "test/cases/truncated_invoice.pdf"]) {
  receipts.push(...run(["extract", c]).receipts);
}
const data = JSON.stringify({ receipts }).replace(/</g, "\\u003c");
const t = fs.readFileSync(path.join(root, "demo", "viewer.template.html"), "utf8");
fs.writeFileSync(path.join(root, "demo", "index.html"), t.replace("__RECEIPT_DATA__", () => data));
console.log("demo/index.html built with " + receipts.length + " receipts");
