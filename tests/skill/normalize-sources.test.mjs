import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);
const INIT = "skills/agentic-bookkeeping/scripts/init-project.mjs";
const NORMALIZE = "skills/agentic-bookkeeping/scripts/normalize-sources.mjs";

test("normalize-sources writes canonical CSVs into bank/ and cards/", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "normalize-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const input = join(root, "input");
  await mkdir(input, { recursive: true });
  await execFileAsync("node", [INIT, "--project", project, "--tax-year", "2025"]);

  await writeFile(join(input, "checking.csv"),
    "txn_id,txn_date,post_date,amount,direction,vendor,category,memo\n" +
    'llc1-T00001,"Aug 18, 2025","Aug 18, 2025","$9,499.13",credit,Brokerage,Gross receipts,c\n');
  await writeFile(join(input, "business_cc.csv"),
    "txn_id,txn_date,post_date,amount,direction,vendor,category,memo\n" +
    "llc1-T00031,2025-01-07,2025-01-07,$99.76,debit,Amazon,Office expense,o\n");
  await writeFile(join(input, "mileage_log.csv"), "date,miles\n2025-01-01,10\n");

  await execFileAsync("node", [NORMALIZE, "--project", project, "--input", input]);

  const bank = await readFile(join(project, "sources", "bank", "checking.csv"), "utf8");
  assert.match(bank, /^date,post_date,amount,account,payee,direction,external_txn_id,category,memo$/m);
  assert.match(bank, /2025-08-18,2025-08-18,9499.13,checking,Brokerage,inflow,llc1-T00001,Gross receipts,c/);
  const cards = await readFile(join(project, "sources", "cards", "business_cc.csv"), "utf8");
  assert.match(cards, /2025-01-07,2025-01-07,99.76,business_cc,Amazon,outflow,llc1-T00031,Office expense,o/);
  // evidence file is ignored
  await assert.rejects(readFile(join(project, "sources", "bank", "mileage_log.csv"), "utf8"));
});
