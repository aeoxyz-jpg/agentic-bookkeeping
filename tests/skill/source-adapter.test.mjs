import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import { cleanAmount, parseFlexibleDate, parseRawCsv, parseRawXlsx, deriveAmountDirection, adaptRows, validateMapping, toCanonicalCsv, applyMappings, CANONICAL_SUFFIX } from "../../skills/agentic-bookkeeping/scripts/lib/source-adapter.mjs";
import { Workbook, SpreadsheetFile } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";

test("cleanAmount strips currency symbols and thousands separators", () => {
  assert.equal(cleanAmount("$4,137.69"), 4137.69);
  assert.equal(cleanAmount("-$508.78"), -508.78);
  assert.equal(cleanAmount("  -$2,600.00 "), -2600);
  assert.equal(cleanAmount("750.00"), 750);
  assert.equal(cleanAmount(-84.53), -84.53);
});

test("cleanAmount handles parenthetical negatives", () => {
  assert.equal(cleanAmount("(84.53)"), -84.53);
  assert.equal(cleanAmount("($1,234.56)"), -1234.56);
});

test("cleanAmount rejects non-numeric input", () => {
  assert.throws(() => cleanAmount(""), /Unparseable amount/);
  assert.throws(() => cleanAmount("N/A"), /Unparseable amount/);
  assert.throws(() => cleanAmount("12.345"), /Unparseable amount/);
});

test("parseFlexibleDate handles ISO, slash, and month-name formats", () => {
  assert.equal(parseFlexibleDate("2025-06-01"), "2025-06-01");
  assert.equal(parseFlexibleDate("01/13/2025"), "2025-01-13");
  assert.equal(parseFlexibleDate("3/12/25"), "2025-03-12");
  assert.equal(parseFlexibleDate("Nov 26, 2025"), "2025-11-26");
  assert.equal(parseFlexibleDate("01/04/2026"), "2026-01-04");
});

test("parseFlexibleDate rejects unparseable dates", () => {
  assert.throws(() => parseFlexibleDate("not a date"), /Unparseable date/);
  assert.throws(() => parseFlexibleDate(""), /Unparseable date/);
});

test("parseRawCsv returns header and row objects, honoring quotes", () => {
  const text = 'Date,Description,Amount\n01/13/2025,"  Commission Deposit ","$4,137.69"\n2025-06-01,misc,750.00\n';
  const { headers, rows } = parseRawCsv(text);
  assert.deepEqual(headers, ["Date", "Description", "Amount"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]["Description"], "  Commission Deposit ");
  assert.equal(rows[0]["Amount"], "$4,137.69");
  assert.equal(rows[1]["Date"], "2025-06-01");
});

// Fixture builder uses the actual @oai/artifact-tool API:
//   Workbook.create() + sheet.getRange().values = [...] + SpreadsheetFile.exportXlsx()
// (spec showed new Workbook()/getCell()/fromWorkbook() which do not exist in this env)
async function xlsxBytes(rows) {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add("Sheet1");
  const colCount = rows[0].length;
  sheet.getRange(`A1:${String.fromCharCode(64 + colCount)}${rows.length}`).values = rows;
  const blob = await SpreadsheetFile.exportXlsx(wb);
  return Buffer.from(blob.data);
}

test("parseRawXlsx returns header and row objects from the first matching sheet", async () => {
  const bytes = await xlsxBytes([
    ["Transaction Date", "Description", "Amount", "Category"],
    ["Nov 26, 2025", "local mls dues", "-$84.53", "Business Services"],
  ]);
  const { headers, rows } = await parseRawXlsx(bytes);
  assert.deepEqual(headers, ["Transaction Date", "Description", "Amount", "Category"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]["Amount"], "-$84.53");
});

test("deriveAmountDirection: sign rule", () => {
  assert.deepEqual(deriveAmountDirection({ Amount: "$4,137.69" }, { directionRule: "sign", columnMap: { amount: "Amount" } }),
    { amount: 4137.69, direction: "inflow" });
  assert.deepEqual(deriveAmountDirection({ Amount: "-$508.78" }, { directionRule: "sign", columnMap: { amount: "Amount" } }),
    { amount: 508.78, direction: "outflow" });
});

test("deriveAmountDirection: dual_columns rule", () => {
  const rule = { directionRule: { dual_columns: { debitCol: "Charge", creditCol: "Credit" } }, columnMap: {} };
  assert.deepEqual(deriveAmountDirection({ Charge: "64.20", Credit: "" }, rule), { amount: 64.2, direction: "outflow" });
  assert.deepEqual(deriveAmountDirection({ Charge: "", Credit: "150.00" }, rule), { amount: 150, direction: "inflow" });
});

test("deriveAmountDirection: dual_columns rejects ambiguous rows", () => {
  const rule = { directionRule: { dual_columns: { debitCol: "Charge", creditCol: "Credit" } }, columnMap: {} };
  assert.throws(() => deriveAmountDirection({ Charge: "10", Credit: "5" }, rule), /ambiguous/i);
  assert.throws(() => deriveAmountDirection({ Charge: "", Credit: "" }, rule), /ambiguous/i);
});

test("deriveAmountDirection: all_inflow / all_outflow", () => {
  assert.deepEqual(deriveAmountDirection({ Amount: "8.62" }, { directionRule: "all_inflow", columnMap: { amount: "Amount" } }),
    { amount: 8.62, direction: "inflow" });
  assert.deepEqual(deriveAmountDirection({ Amount: "-99" }, { directionRule: "all_outflow", columnMap: { amount: "Amount" } }),
    { amount: 99, direction: "outflow" });
});

// Task 6: adaptRows
const chaseMapping = {
  source: "sources/bank/chase_business_checking_2025.csv",
  columnMap: { date: "Posting Date", amount: "Amount", payee: "Description" },
  accountLabel: "business_checking",
  directionRule: "sign",
};

test("adaptRows maps, derives direction, and ties out", () => {
  const rows = [
    { "Posting Date": "01/13/2025", "Description": "  Commission Deposit ", "Amount": "$4,137.69", "Balance": "x" },
    { "Posting Date": "03/06/2025", "Description": "YARD SIGN CO", "Amount": "-$508.78", "Balance": "x" },
  ];
  const { canonical, quarantined, tieOut } = adaptRows(rows, chaseMapping, 2025);
  assert.equal(quarantined.length, 0);
  assert.equal(canonical.length, 2);
  assert.deepEqual(canonical[0], {
    date: "2025-01-13", post_date: "2025-01-13", amount: "4137.69", account: "business_checking",
    payee: "Commission Deposit", direction: "inflow", category: "", memo: "", external_txn_id: "",
  });
  assert.equal(canonical[1].direction, "outflow");
  assert.equal(canonical[1].amount, "508.78");
  assert.equal(tieOut.ok, true);
});

test("adaptRows quarantines cross-period rows", () => {
  const rows = [
    { "Posting Date": "01/04/2026", "Description": "commission deposit", "Amount": "$6,560.86" },
  ];
  const { canonical, quarantined } = adaptRows(rows, chaseMapping, 2025);
  assert.equal(canonical.length, 0);
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "cross_period");
});

test("adaptRows synthesizes payee for missing vendor (does not quarantine)", () => {
  const rows = [{ "Posting Date": "06/01/2025", "Description": "   ", "Amount": "-$75.00" }];
  const { canonical, quarantined } = adaptRows(rows, chaseMapping, 2025);
  assert.equal(quarantined.length, 0);
  assert.equal(canonical.length, 1);
  assert.equal(canonical[0].payee, "(missing vendor)");
});

test("adaptRows quarantines unparseable rows", () => {
  const rows = [{ "Posting Date": "06/01/2025", "Description": "bad", "Amount": "N/A" }];
  const { canonical, quarantined } = adaptRows(rows, chaseMapping, 2025);
  assert.equal(canonical.length, 0);
  assert.equal(quarantined.length, 1);
  assert.equal(quarantined[0].reason, "parse_error");
});

// Task 7: validateMapping + toCanonicalCsv
test("validateMapping accepts a well-formed mapping", () => {
  validateMapping({
    source: "sources/bank/x.csv", accountLabel: "business_checking",
    directionRule: "sign", columnMap: { date: "Posting Date", amount: "Amount", payee: "Description" },
  }, ["Posting Date", "Amount", "Description", "Balance"]);
});

test("validateMapping rejects unknown columns and bad rules", () => {
  assert.throws(() => validateMapping(
    { source: "s", accountLabel: "a", directionRule: "sign", columnMap: { date: "Nope", amount: "Amount", payee: "Description" } },
    ["Amount", "Description"]), /unknown column/i);
  assert.throws(() => validateMapping(
    { source: "s", accountLabel: "a", directionRule: "bogus", columnMap: { date: "D", amount: "A", payee: "P" } },
    ["D", "A", "P"]), /directionRule/);
  assert.throws(() => validateMapping(
    { source: "s", accountLabel: "", directionRule: "sign", columnMap: { date: "D", amount: "A", payee: "P" } },
    ["D", "A", "P"]), /accountLabel/);
});

test("adaptRows folds source category into memo as cat:<value>", () => {
  const mapping = {
    columnMap: { date: "Transaction Date", amount: "Amount", payee: "Description", category: "Category" },
    accountLabel: "business_credit_card", directionRule: "sign",
  };
  const { canonical } = adaptRows(
    [{ "Transaction Date": "2025-11-26", "Description": "mls dues", "Amount": "-84.53", "Category": "Business Services" }],
    mapping, 2025);
  assert.equal(canonical[0].memo, "cat:Business Services");
  assert.equal(canonical[0].category, "");
});

test("adaptRows prefixes existing memo before cat:<value>", () => {
  const mapping = {
    columnMap: { date: "Transaction Date", amount: "Amount", payee: "Description", category: "Category", memo: "Note" },
    accountLabel: "business_credit_card", directionRule: "sign",
  };
  const { canonical } = adaptRows(
    [{ "Transaction Date": "2025-11-26", "Description": "mls dues", "Amount": "-84.53", "Category": "Business Services", "Note": "ref 99" }],
    mapping, 2025);
  assert.equal(canonical[0].memo, "ref 99 cat:Business Services");
});

test("toCanonicalCsv emits fixed header order and escapes fields", () => {
  const csv = toCanonicalCsv([
    { date: "2025-01-13", post_date: "2025-01-13", amount: "4137.69", account: "business_checking",
      payee: "  Commission, Deposit ", direction: "inflow", category: "", memo: "", external_txn_id: "" },
  ]);
  const lines = csv.trim().split("\n");
  assert.equal(lines[0], "date,post_date,amount,account,payee,direction,category,memo,external_txn_id");
  assert.equal(lines[1], '2025-01-13,2025-01-13,4137.69,business_checking,"  Commission, Deposit ",inflow,,,');
});

// Task 8: applyMappings
async function tinyApplyProject(t) {
  const project = await mkdtemp(join(tmpdir(), "adapter-apply-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "work"), { recursive: true });
  await mkdir(join(project, "sources", "bank"), { recursive: true });
  const raw = 'Posting Date,Description,Amount,Balance\n01/13/2025,Commission Deposit,"$4,137.69","$9,137.69"\n01/04/2026,commission deposit,"$6,560.86","$x"\n';
  const rawPath = join(project, "sources", "bank", "chase.csv");
  await writeFile(rawPath, raw);
  const hash = createHash("sha256").update(await readFile(rawPath)).digest("hex");
  await writeFile(join(project, "work", "source_inventory.json"), JSON.stringify({
    generatedAt: "2026-01-01T00:00:00.000Z",
    sources: [{ path: "sources/bank/chase.csv", hash, size: raw.length, ext: ".csv", numericEligible: true }],
  }, null, 2) + "\n");
  await writeFile(join(project, "work", "source_mappings.jsonl"), JSON.stringify({
    source: "sources/bank/chase.csv", accountLabel: "business_checking",
    directionRule: "sign", columnMap: { date: "Posting Date", amount: "Amount", payee: "Description" },
  }) + "\n");
  return project;
}

test("applyMappings writes canonical file, quarantines cross-period, rewrites inventory", async (t) => {
  const project = await tinyApplyProject(t);
  const summary = await applyMappings({ project, taxYear: 2025 });
  assert.equal(summary.sources[0].importedCount, 1);
  assert.equal(summary.sources[0].quarantinedCount, 1);

  const canonical = await readFile(join(project, "sources", "bank", "chase.canonical.csv"), "utf8");
  assert.match(canonical, /^date,post_date,amount,account,payee,direction,category,memo,external_txn_id/);
  assert.match(canonical, /2025-01-13,2025-01-13,4137.69,business_checking,Commission Deposit,inflow/);

  const quarantine = (await readFile(join(project, "work", "quarantine.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(quarantine.length, 1);
  assert.equal(quarantine[0].reason, "cross_period");

  const inventory = JSON.parse(await readFile(join(project, "work", "source_inventory.json"), "utf8"));
  const rawEntry = inventory.sources.find((s) => s.path === "sources/bank/chase.csv");
  const canonEntry = inventory.sources.find((s) => s.path === "sources/bank/chase.canonical.csv");
  assert.equal(rawEntry.numericEligible, false);
  assert.equal(canonEntry.numericEligible, true);
  assert.match(canonEntry.hash, /^[a-f0-9]{64}$/);
});

test("applyMappings dedups canonical path on re-run (no duplicate inventory entries)", async (t) => {
  const project = await tinyApplyProject(t);
  // Simulate a prior run + re-scan: inventory already lists the canonical file.
  const invPath = join(project, "work", "source_inventory.json");
  const inv = JSON.parse(await readFile(invPath, "utf8"));
  inv.sources.push({ path: "sources/bank/chase.canonical.csv", hash: "0".repeat(64), size: 1, ext: ".csv", numericEligible: true });
  await writeFile(invPath, JSON.stringify(inv, null, 2) + "\n");

  await applyMappings({ project, taxYear: 2025 });

  const after = JSON.parse(await readFile(invPath, "utf8"));
  const canonEntries = after.sources.filter((s) => s.path === "sources/bank/chase.canonical.csv");
  assert.equal(canonEntries.length, 1, "exactly one canonical entry, not duplicated");
  assert.equal(canonEntries[0].numericEligible, true);
  // and no path appears twice overall
  const paths = after.sources.map((s) => s.path);
  assert.equal(new Set(paths).size, paths.length, "no duplicate paths");
});

test("adapt-sources CLI runs the orchestrator end to end", async (t) => {
  const project = await tinyApplyProject(t);
  const tasksCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "generate-adaptation-tasks.mjs");
  const adaptCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "adapt-sources.mjs");
  await execFileAsync("node", [tasksCli, "--project", project]);
  const { stdout } = await execFileAsync("node", [adaptCli, "--project", project, "--tax-year", "2025"]);
  const summary = JSON.parse(stdout);
  assert.equal(summary.sources[0].importedCount, 1);
  assert.equal(summary.quarantinedTotal, 1);
});

test("CANONICAL_SUFFIX is the canonical-file suffix", () => {
  assert.equal(CANONICAL_SUFFIX, ".canonical.csv");
});
