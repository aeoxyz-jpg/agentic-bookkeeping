import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { generate } from "../fixtures/generate.mjs";
import { FORMAT_PROFILES } from "../fixtures/lib/formats.mjs";
import { SpreadsheetFile, FileBlob } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";

const execFileAsync = promisify(execFile);
const scripts = (name) => join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", name);
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const KIND = { business_checking: "bank", savings: "bank", business_credit_card: "cards", personal_credit_card: "cards" };
const GROUNDING = {
  Advertising: "irs_2025_schedule_c_instructions", "Commissions and fees": "irs_2025_schedule_c_instructions",
  "Contract labor": "irs_2025_schedule_c_instructions", "Other / CPA classify": "irs_2025_schedule_c_instructions",
  "Office/software": "irs_2025_pub_334", "Legal and professional services": "irs_2025_pub_334",
  "Dues and licenses": "irs_2025_pub_334", "Phone and internet": "irs_2025_pub_334",
  Travel: "irs_2025_pub_463", Meals: "irs_2025_pub_463", "Car and truck": "irs_2025_pub_463",
  "Personal/non-deductible": "irs_recordkeeping_page",
};
function classify(merchant, memo) {
  const v = (merchant || "").toLowerCase();
  const hint = (memo.match(/cat:(.+)$/) || [])[1] || "";
  if (hint === "Travel") return ["Travel", 100];
  if (hint === "Restaurant") return ["Meals", 100];
  if (hint === "Fuel") return ["Car and truck", 100];
  if (hint === "Business Services") return ["Legal and professional services", 100];
  if (hint === "Merchandise" || hint === "Office") return ["Office/software", 100];
  if (hint === "Other" || hint === "Uncategorized") return ["Other / CPA classify", 0];
  if (/facebook ads|realtor\.com|yard sign/.test(v)) return ["Advertising", 100];
  if (/re\/max|referral/.test(v)) return ["Commissions and fees", 100];
  if (/assoc.*realtor|mls dues|license/.test(v)) return ["Dues and licenses", 100];
  if (/staples|amazon business|office depot|ups +store/.test(v)) return ["Office/software", 100];
  if (/comcast|at&t/.test(v)) return ["Phone and internet", 100];
  if (/costco gas|shell/.test(v)) return ["Car and truck", 100];
  if (/panera|starbucks/.test(v)) return ["Meals", 100];
  if (/drone media/.test(v)) return ["Contract labor", 100];
  if (/staged homes/.test(v)) return ["Advertising", 100];
  if (/transfer to savings/.test(v)) return ["Personal/non-deductible", 0];
  if (/chipotle|spotify|netflix|target|whole foods|walgreens|home depot|uber/.test(v)) return ["Personal/non-deductible", 0];
  return ["Other / CPA classify", 0];
}

test("package shows multi-category preliminary Expense_Summary from agent proposals", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "prelim-expense-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { files } = generate({});
  await execFileAsync("node", [scripts("init-project.mjs"), "--project", project, "--tax-year", "2025"]);
  for (const f of files) {
    const abs = join(project, "sources", KIND[f.account], f.name);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.content);
  }
  const mappings = files.map((f) => ({ source: `sources/${KIND[f.account]}/${f.name}`, ...FORMAT_PROFILES.default[f.account].mapping }));
  await execFileAsync("node", [scripts("scan-sources.mjs"), "--project", project]);
  await execFileAsync("node", [scripts("generate-adaptation-tasks.mjs"), "--project", project]);
  await writeFile(join(project, "work", "source_mappings.jsonl"), mappings.map((m) => JSON.stringify(m)).join("\n") + "\n");
  await execFileAsync("node", [scripts("adapt-sources.mjs"), "--project", project, "--tax-year", "2025"]);
  await execFileAsync("node", [scripts("import-structured.mjs"), "--project", project]);
  await execFileAsync("node", [scripts("generate-classification-tasks.mjs"), "--project", project]);
  const tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const batches = tasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "prelim-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x) => {
      const [cat, bu] = classify(x.merchant, x.memo || "");
      return { tx_id: x.tx_id, proposed_category: cat, proposed_business_use_pct: bu, confidence: 0.9, grounding_id: GROUNDING[cat], reason: `agent: ${cat}`, needs_user_question: false, question: "" };
    }),
  }));
  await writeFile(join(project, "work", "classification_proposals.jsonl"), batches.map((b) => JSON.stringify(b)).join("\n") + "\n");
  await execFileAsync("node", [scripts("import-classification-proposals.mjs"), "--project", project]);
  await new Promise((r) => execFile("node", [scripts("export-package.mjs"), "--project", project], () => r()));

  const wb = await SpreadsheetFile.importXlsx(new FileBlob(await readFile(join(project, "output", "cpa_bookkeeping_package_2025.xlsx")), XLSX));
  const rows = wb.worksheets.items.find((s) => s.name === "Expense_Summary").getUsedRange().values.slice(4);
  const categories = rows.map((r) => String(r[0]));
  assert.ok(categories.length >= 4, `expected multiple categories, got ${JSON.stringify(categories)}`);
  for (const expected of ["Advertising", "Office/software", "Dues and licenses"]) {
    assert.ok(categories.includes(expected), `missing category ${expected} in ${JSON.stringify(categories)}`);
  }
  // SP3: Expense_Summary covers outflows only; inflows live in Income_Summary, never here.
  const totalRows = rows.reduce((n, r) => n + Number(r[2]), 0);
  assert.equal(totalRows, 148, "every imported outflow is in exactly one category row");
  for (const r of rows) assert.ok(Number(r[3]) !== 0 || String(r[0]) === "Other / CPA classify", `category ${r[0]} has zero statement amount`);

  // Personal noise is classified and excluded (shows as a Personal row with $0 deductible).
  const personalRow = rows.find((r) => String(r[0]) === "Personal/non-deductible");
  assert.ok(personalRow, `expected a Personal/non-deductible category row in ${JSON.stringify(categories)}`);
  assert.ok(Number(personalRow[2]) >= 40, `expected the bulk of the 45 personal-noise rows here, got ${personalRow[2]}`);
  assert.equal(Number(personalRow[4]), 0, "personal deductible must be 0 (excluded from deductions)");
});

test("alias category spellings validate and export end-to-end", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "alias-cat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { files } = generate({});
  await execFileAsync("node", [scripts("init-project.mjs"), "--project", project, "--tax-year", "2025"]);
  for (const f of files) {
    const abs = join(project, "sources", KIND[f.account], f.name);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.content);
  }
  const mappings = files.map((f) => ({ source: `sources/${KIND[f.account]}/${f.name}`, ...FORMAT_PROFILES.default[f.account].mapping }));
  await execFileAsync("node", [scripts("scan-sources.mjs"), "--project", project]);
  await execFileAsync("node", [scripts("generate-adaptation-tasks.mjs"), "--project", project]);
  await writeFile(join(project, "work", "source_mappings.jsonl"), mappings.map((m) => JSON.stringify(m)).join("\n") + "\n");
  await execFileAsync("node", [scripts("adapt-sources.mjs"), "--project", project, "--tax-year", "2025"]);
  await execFileAsync("node", [scripts("import-structured.mjs"), "--project", project]);
  await execFileAsync("node", [scripts("generate-classification-tasks.mjs"), "--project", project]);
  const tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ALIAS = { "Office expense": "irs_2025_schedule_c_instructions", "Telephone": "irs_2025_schedule_c_instructions", "Personal (non-deductible)": "irs_recordkeeping_page" };
  const keys = Object.keys(ALIAS);
  const batches = tasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "alias-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x, i) => {
      const cat = keys[i % keys.length];
      return { tx_id: x.tx_id, proposed_category: cat, proposed_business_use_pct: cat === "Personal (non-deductible)" ? 0 : 100, confidence: 0.9, grounding_id: ALIAS[cat], reason: `alias: ${cat}`, needs_user_question: false, question: "" };
    }),
  }));
  await writeFile(join(project, "work", "classification_proposals.jsonl"), batches.map((b) => JSON.stringify(b)).join("\n") + "\n");
  const imp = await new Promise((r) => execFile("node", [scripts("import-classification-proposals.mjs"), "--project", project], (e, so) => r({ code: e ? (e.code ?? 1) : 0, stdout: so ?? "" })));
  assert.equal(imp.code, 0, `import-classification-proposals failed: ${imp.stdout}`);
  const val = await new Promise((r) => execFile("node", [scripts("validate-package.mjs"), "--project", project], (e, so) => r({ stdout: so ?? "" })));
  const report = JSON.parse(val.stdout);
  const codes = new Set((report.blockers ?? []).map((b) => b.code));
  assert.ok(!codes.has("category_tax_line_mismatch"), `alias category blocked: ${JSON.stringify([...codes])}`);
  assert.ok(!codes.has("category_detail_mismatch"), `alias category detail blocked: ${JSON.stringify([...codes])}`);
  await new Promise((r) => execFile("node", [scripts("export-package.mjs"), "--project", project], () => r()));
  const wb = await SpreadsheetFile.importXlsx(new FileBlob(await readFile(join(project, "output", "cpa_bookkeeping_package_2025.xlsx")), XLSX));
  const categories = wb.worksheets.items.find((s) => s.name === "Expense_Summary").getUsedRange().values.slice(4).map((r) => String(r[0]));
  assert.ok(categories.includes("Office expense"), `alias 'Office expense' not in Expense_Summary: ${JSON.stringify(categories)}`);
});
