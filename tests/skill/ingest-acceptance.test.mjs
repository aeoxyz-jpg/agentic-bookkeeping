import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBookkeepingStore, listTransactions } from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";

const execFileAsync = promisify(execFile);
const S = "skills/agentic-bookkeeping/scripts";
const DATASET = "dataset/input/llc1_realestate_solo";

async function datasetPresent() {
  try { await access(join(DATASET, "checking.csv")); return true; } catch { return false; }
}

test("llc1 dirty CSVs ingest into the store with source txn_ids", async (t) => {
  if (!(await datasetPresent())) { t.skip("dataset/input/llc1 not present"); return; }
  const root = await mkdtemp(join(tmpdir(), "ingest-llc1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");

  await execFileAsync("node", [`${S}/init-project.mjs`, "--project", project, "--tax-year", "2025"]);
  await execFileAsync("node", [`${S}/normalize-sources.mjs`, "--project", project, "--input", DATASET]);
  await execFileAsync("node", [`${S}/scan-sources.mjs`, "--project", project]);
  await execFileAsync("node", [`${S}/import-structured.mjs`, "--project", project]);

  const db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
  try {
    const rows = listTransactions(db, { taxYear: 2025 });
    assert.equal(rows.length, 710);
    assert.equal(rows.every((r) => /^llc1-T\d{5}$/.test(r.external_ref)), true);
    assert.equal(rows.every((r) => r.amount >= 0), true);
    assert.equal(rows.every((r) => r.direction === "inflow" || r.direction === "outflow"), true);
    const accounts = new Set(rows.map((r) => r.account));
    assert.deepEqual([...accounts].sort(),
      ["business_cc", "checking", "personal_cc", "savings"]);
  } finally {
    db.close();
  }
});
