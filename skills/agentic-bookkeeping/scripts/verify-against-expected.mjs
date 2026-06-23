import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { diffTable } from "./lib/csv-verifier.mjs";

const USAGE = "Usage: node scripts/verify-against-expected.mjs --project <path> --expected <dir>";

function parseArgs(args) {
  const allowed = new Set(["--project", "--expected"]);
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (!allowed.has(flag)) throw new Error(`Unknown argument: ${flag}\n${USAGE}`);
    if (values.has(flag)) throw new Error(`Duplicate argument: ${flag}\n${USAGE}`);
    const value = args[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    values.set(flag, value);
    i += 1;
  }
  const project = values.get("--project");
  const expected = values.get("--expected");
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  if (!expected) throw new Error(`Missing required argument: --expected\n${USAGE}`);
  return { project, expected };
}

const CATEGORIZED_DETERMINISTIC = [
  "txn_id", "llc_id", "account", "txn_date", "post_date", "amount", "direction",
  "vendor_raw", "line_item", "deductible_pct", "is_personal", "is_owner_draw",
  "needs_accountant_decision",
];
const CATEGORIZED_TOLERANT = [
  "canonical_vendor", "confidence", "alt_line_item", "decision_question", "audit_flag", "audit_note",
];
const SCHEDULE_C_DETERMINISTIC = [
  "line_item", "line_number", "total_amount", "txn_count", "deductible_amount", "notes",
];

const { project, expected } = parseArgs(process.argv.slice(2));
const outDir = join(project, "output");

const tables = [
  { file: "categorized_transactions.csv", key: "txn_id", det: CATEGORIZED_DETERMINISTIC, tol: CATEGORIZED_TOLERANT },
  { file: "schedule_c_summary.csv", key: "line_item", det: SCHEDULE_C_DETERMINISTIC, tol: [] },
];

let ok = true;
const report = {};
for (const t of tables) {
  const expectedText = await readFile(join(expected, t.file), "utf8");
  const actualText = await readFile(join(outDir, t.file), "utf8");
  const r = diffTable(expectedText, actualText, { key: t.key, deterministic: t.det, tolerant: t.tol });
  report[t.file] = { ok: r.ok, differences: r.differences.slice(0, 20), differenceCount: r.differences.length };
  if (!r.ok) ok = false;
}

console.log(JSON.stringify({ ok, report }, null, 2));
if (!ok) process.exit(1);
