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

// `count` is the raw transaction-row total per LLC (checking+savings+business_cc+personal_cc).
// Pin to the actual printed transactionCount in Step 2; a mismatch is itself a finding.
const CASES = [
  { llc: "llc2", input: "dataset/input/llc2_realestate_team", count: 736 },
  { llc: "llc3", input: "dataset/input/llc3_insurance_solo", count: 746 },
];

for (const { llc, input, count } of CASES) {
  test(`${llc} clears import-structured after the post_date grace window`, async (t) => {
    try { await access(join(input, "checking.csv")); } catch { t.skip(`${input} not present`); return; }
    const root = await mkdtemp(join(tmpdir(), `import-${llc}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = join(root, "project");

    await execFileAsync("node", [`${S}/init-project.mjs`, "--project", project, "--tax-year", "2025"]);
    await execFileAsync("node", [`${S}/normalize-sources.mjs`, "--project", project, "--input", input]);
    await execFileAsync("node", [`${S}/scan-sources.mjs`, "--project", project]);
    await execFileAsync("node", [`${S}/import-structured.mjs`, "--project", project]);

    const db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
    try {
      const rows = listTransactions(db, { taxYear: 2025 });
      assert.equal(rows.length, count);
      assert.equal(rows.every((r) => new RegExp(`^${llc}-T\\d{5}$`).test(r.external_ref)), true);
      assert.equal(rows.every((r) => r.direction === "inflow" || r.direction === "outflow"), true);
    } finally {
      db.close();
    }
  });
}
