import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { generate } from "../fixtures/generate.mjs";
import { FORMAT_PROFILES } from "../fixtures/lib/formats.mjs";
import { SpreadsheetFile, FileBlob } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";
import {
  createBookkeepingStore,
  insertIncomeClassification,
  insertSourceDocument,
  insertLedgerTransaction,
  insertGroundingRules,
  listIncomeClassifications,
  insertExpenseClassification,
  listReviewItems,
} from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";
import { GROUNDING_RULES } from "../../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";
import { reconstructIncomeClassificationTasks, generateIncomeClassificationTasks } from "../../skills/agentic-bookkeeping/scripts/lib/income-classification-tasks.mjs";
import { INCOME_CATEGORIES } from "../../skills/agentic-bookkeeping/scripts/lib/classification-taxonomy.mjs";
import { importIncomeClassificationProposals } from "../../skills/agentic-bookkeeping/scripts/lib/income-proposal-importer.mjs";

function freshDb() {
  // createBookkeepingStore(":memory:") applies the full schema and returns the db.
  return createBookkeepingStore(":memory:");
}

test("income_classifications round-trips through insert and list", () => {
  const db = freshDb();

  // Seed a source_documents row — match actual schema (period_start/period_end required).
  db.exec(`INSERT INTO source_documents (
    source_id, file_name, doc_type, institution, platform, account_last4,
    tax_year, period_start, period_end, hash, extraction_status, row_count, version
  ) VALUES (
    'src1','bank.csv','bank','Chase','','',
    2025,'2025-01-01','2025-12-31','h1','loaded',1,1
  )`);

  // Seed a ledger_transactions row.
  db.exec(`INSERT INTO ledger_transactions (
    tx_id, source_id, source_location, transaction_date, post_date,
    amount, direction, payee, memo, account, normalized_payee,
    duplicate_group_id, extraction_confidence, external_ref
  ) VALUES (
    'tx1','src1','r1','2025-03-01','2025-03-01',
    5000,'inflow','BROKERAGE LLC','commission','Checking','BROKERAGE LLC',
    '',1,NULL
  )`);

  insertIncomeClassification(db, {
    txId: "tx1",
    incomeCategory: "Business income",
    scheduleCLineStaging: "Schedule C - Gross receipts (Line 1)",
    includedInIncome: 1,
    groundingId: "g1",
    confidence: 0.75,
    reviewStatus: "Needs review",
    reviewReason: "Inflow classified as income.",
  });

  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].income_category, "Business income");
  assert.equal(rows[0].included_in_income, 1);
  assert.equal(rows[0].tax_year, 2025);
});

test("income task generation emits only inflows with INCOME_CATEGORIES", () => {
  const db = freshDb();

  // Seed a source_documents row — match actual schema (period_start/period_end required).
  db.exec(`INSERT INTO source_documents (
    source_id, file_name, doc_type, institution, platform, account_last4,
    tax_year, period_start, period_end, hash, extraction_status, row_count, version
  ) VALUES (
    'src1','bank.csv','bank','Chase','','',
    2025,'2025-01-01','2025-12-31','h1','loaded',1,1
  )`);

  // Seed an inflow and an outflow — only the inflow should appear in tasks.
  db.exec(`INSERT INTO ledger_transactions (
    tx_id, source_id, source_location, transaction_date, post_date,
    amount, direction, payee, memo, account, normalized_payee,
    duplicate_group_id, extraction_confidence, external_ref
  ) VALUES (
    'in1','src1','r1','2025-03-01','2025-03-01',
    5000,'inflow','BROKERAGE LLC','commission','Checking','BROKERAGE LLC',
    '',1,NULL
  )`);
  db.exec(`INSERT INTO ledger_transactions (
    tx_id, source_id, source_location, transaction_date, post_date,
    amount, direction, payee, memo, account, normalized_payee,
    duplicate_group_id, extraction_confidence, external_ref
  ) VALUES (
    'out1','src1','r2','2025-03-15','2025-03-15',
    40,'outflow','YARD SIGN CO','signage','Checking','YARD SIGN CO',
    '',1,NULL
  )`);

  const context = { taxYear: 2025, industryProfile: "real_estate", autoAcceptThreshold: 250 };
  const tasks = reconstructIncomeClassificationTasks(db, context);
  const allTx = tasks.flatMap((t) => t.transactions.map((x) => x.tx_id));
  assert.deepEqual(allTx, ["in1"]); // outflow excluded
  assert.deepEqual(tasks[0].allowed_categories, [...INCOME_CATEGORIES]);
  assert.ok(tasks[0].batch_id.startsWith("inc_")); // namespaced, cannot collide with expense batches
});

// --- Income proposal importer tests (Task 5, SP2) ---

async function incomeProject(t) {
  const project = await mkdtemp(join(tmpdir(), "income-proposals-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(project, { recursive: true, force: true });
  });
  await mkdir(join(project, "work"));
  await mkdir(join(project, "profile"));
  await writeFile(
    join(project, "profile", "business-profile.json"),
    `${JSON.stringify({ taxYear: 2025, industryProfile: "real_estate" })}\n`
  );
  const db = createBookkeepingStore(":memory:");
  insertGroundingRules(db, GROUNDING_RULES);
  insertSourceDocument(db, {
    sourceId: "src1", fileName: "bank.csv", docType: "bank_csv", institution: "bank",
    platform: "sources/bank/bank.csv", accountLast4: "", taxYear: 2025,
    periodStart: "2025-01-01", periodEnd: "2025-12-31", hash: "h1",
    extractionStatus: "loaded", rowCount: 1,
  });
  insertLedgerTransaction(db, {
    txId: "in1", sourceId: "src1", sourceLocation: "sources/bank/bank.csv#row=1",
    transactionDate: "2025-03-01", postDate: "2025-03-01", amount: 5000, direction: "inflow",
    payee: "BROKERAGE LLC", memo: "commission", account: "Checking",
    normalizedPayee: "BROKERAGE LLC", duplicateGroupId: "", extractionConfidence: 1,
  });
  return { project, db };
}

async function writeIncomeProposal(project, { incomeCategory, groundingId, txId = "in1", netsAgainstCategory = "" }) {
  const taskLine = (await readFile(join(project, "work", "income_classification_tasks.jsonl"), "utf8"))
    .trim().split("\n")[0];
  const task = JSON.parse(taskLine);
  const line = {
    batch_id: task.batch_id,
    task_digest: task.task_digest,
    model_context: { prompt_version: "p1", taxonomy_version: task.taxonomy_version },
    proposals: [{
      tx_id: txId,
      proposed_income_category: incomeCategory,
      confidence: 0.8,
      grounding_id: groundingId,
      reason: "Inflow classified.",
      needs_user_question: false,
      question: "",
      nets_against_category: netsAgainstCategory,
    }],
  };
  await writeFile(
    join(project, "work", "income_classification_proposals.jsonl"),
    JSON.stringify(line) + "\n"
  );
}

test("income proposal import upserts a Needs-review business-income classification", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, {
    incomeCategory: "Business income",
    groundingId: "irs_2025_schedule_c_instructions",
  });
  const summary = await importIncomeClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(summary.status, "passed");
  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].income_category, "Business income");
  assert.equal(rows[0].included_in_income, 1);
  assert.equal(rows[0].schedule_c_line_staging, "Schedule C - Gross receipts (Line 1)");
  assert.equal(rows[0].review_status, "Needs review");
});

test("income proposal import — transfer excluded: included_in_income is 0", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, {
    incomeCategory: "Internal transfer",
    groundingId: "irs_recordkeeping_page",
  });
  const summary = await importIncomeClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(summary.status, "passed");
  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].income_category, "Internal transfer");
  assert.equal(rows[0].included_in_income, 0);
  assert.equal(rows[0].schedule_c_line_staging, "Exclude - account transfer");
});

test("income proposal import — grounding mismatch rejected without DB mutation", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  // Business income requires schedule-c grounding, not recordkeeping — should reject.
  await writeIncomeProposal(project, {
    incomeCategory: "Business income",
    groundingId: "irs_recordkeeping_page",
  });
  await assert.rejects(() => importIncomeClassificationProposals(db, { project, taxYear: 2025 }));
  assert.equal(listIncomeClassifications(db, { taxYear: 2025 }).length, 0);
});

// --- End-to-end export test (Task 7, SP2): classified business income surfaces in the workbook ---

const execFileAsync = promisify(execFile);
const e2eScripts = (name) => join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", name);
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const E2E_KIND = { business_checking: "bank", savings: "bank", business_credit_card: "cards", personal_credit_card: "cards" };

// Expense-side classifier (mirrors preliminary-expense-subtotals.test.mjs) so expense
// classification still happens and validation stays green.
const E2E_GROUNDING = {
  Advertising: "irs_2025_schedule_c_instructions", "Commissions and fees": "irs_2025_schedule_c_instructions",
  "Contract labor": "irs_2025_schedule_c_instructions", "Other / CPA classify": "irs_2025_schedule_c_instructions",
  "Office/software": "irs_2025_pub_334", "Legal and professional services": "irs_2025_pub_334",
  "Dues and licenses": "irs_2025_pub_334", "Phone and internet": "irs_2025_pub_334",
  Travel: "irs_2025_pub_463", Meals: "irs_2025_pub_463", "Car and truck": "irs_2025_pub_463",
  "Personal/non-deductible": "irs_recordkeeping_page",
};
function e2eClassify(merchant, memo) {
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

// Income-side classifier: inspect merchant/memo and map to an income category.
const INCOME_GROUNDING = {
  "Business income": "irs_2025_schedule_c_instructions",
  "Other / CPA classify": "irs_2025_schedule_c_instructions",
  "Internal transfer": "irs_recordkeeping_page",
  "Interest income": "irs_recordkeeping_page",
  "Refund / reimbursement": "irs_recordkeeping_page",
  "Owner contribution": "irs_recordkeeping_page",
};
function classifyIncome(merchant, memo) {
  const v = `${merchant || ""} ${memo || ""}`.toLowerCase();
  if (/commission|deposit|realty|re\/max|brokerage|closing/.test(v)) return "Business income";
  if (/transfer/.test(v)) return "Internal transfer";
  if (/interest/.test(v)) return "Interest income";
  if (/refund|return|reversal|credit/.test(v)) return "Refund / reimbursement";
  if (/owner|capital|contribution/.test(v)) return "Owner contribution";
  return "Other / CPA classify";
}

test("export surfaces classified business income from synthetic inflows", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "income-export-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { files } = generate({});
  await execFileAsync("node", [e2eScripts("init-project.mjs"), "--project", project, "--tax-year", "2025"]);
  for (const f of files) {
    const abs = join(project, "sources", E2E_KIND[f.account], f.name);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.content);
  }
  const mappings = files.map((f) => ({ source: `sources/${E2E_KIND[f.account]}/${f.name}`, ...FORMAT_PROFILES.default[f.account].mapping }));
  await execFileAsync("node", [e2eScripts("scan-sources.mjs"), "--project", project]);
  await execFileAsync("node", [e2eScripts("generate-adaptation-tasks.mjs"), "--project", project]);
  await writeFile(join(project, "work", "source_mappings.jsonl"), mappings.map((m) => JSON.stringify(m)).join("\n") + "\n");
  await execFileAsync("node", [e2eScripts("adapt-sources.mjs"), "--project", project, "--tax-year", "2025"]);
  await execFileAsync("node", [e2eScripts("import-structured.mjs"), "--project", project]);
  await execFileAsync("node", [e2eScripts("generate-classification-tasks.mjs"), "--project", project]);

  // Expense classification (keeps validation green).
  const expenseTasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const expenseBatches = expenseTasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "income-export-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x) => {
      const [cat, bu] = e2eClassify(x.merchant, x.memo || "");
      return { tx_id: x.tx_id, proposed_category: cat, proposed_business_use_pct: bu, confidence: 0.9, grounding_id: E2E_GROUNDING[cat], reason: `agent: ${cat}`, needs_user_question: false, question: "" };
    }),
  }));
  await writeFile(join(project, "work", "classification_proposals.jsonl"), expenseBatches.map((b) => JSON.stringify(b)).join("\n") + "\n");

  // Income classification — drive the income side from income_classification_tasks.jsonl.
  const incomeTasks = (await readFile(join(project, "work", "income_classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const foundCategories = {};
  const incomeBatches = incomeTasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "income-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x) => {
      const cat = classifyIncome(x.merchant, x.memo || "");
      foundCategories[cat] = (foundCategories[cat] ?? 0) + 1;
      return { tx_id: x.tx_id, proposed_income_category: cat, confidence: 0.85, grounding_id: INCOME_GROUNDING[cat], reason: `income: ${cat}`, needs_user_question: false, question: "", nets_against_category: "" };
    }),
  }));
  await writeFile(join(project, "work", "income_classification_proposals.jsonl"), incomeBatches.map((b) => JSON.stringify(b)).join("\n") + "\n");
  // Surface what the synthetic data actually contained for diagnosis.
  t.diagnostic(`income categories found: ${JSON.stringify(foundCategories)}`);

  // Import imports BOTH expense and income proposals.
  await execFileAsync("node", [e2eScripts("import-classification-proposals.mjs"), "--project", project]);

  // Validation should not raise income-specific blockers.
  const val = await new Promise((r) => execFile("node", [e2eScripts("validate-package.mjs"), "--project", project], (e, so) => r({ stdout: so ?? "" })));
  const report = JSON.parse(val.stdout);
  const blockerCodes = (report.blockers ?? []).map((b) => b.code);
  assert.ok(!blockerCodes.some((c) => c.startsWith("income_")), `income blocker present: ${JSON.stringify(blockerCodes)}`);

  await new Promise((r) => execFile("node", [e2eScripts("export-package.mjs"), "--project", project], () => r()));

  // The export only emits when validation passes, so the file's presence proves it passed.
  const wb = await SpreadsheetFile.importXlsx(new FileBlob(await readFile(join(project, "output", "cpa_bookkeeping_package_2025.xlsx")), XLSX));
  const incomeSheet = wb.worksheets.items.find((s) => s.name === "Income_Summary");
  const used = incomeSheet.getUsedRange().values;
  const flat = used.map((r) => r.map((c) => String(c)).join("|")).join("\n");

  assert.ok(/Preliminary business income by category/.test(flat), "missing business-income-by-category section header");

  // Locate the classified income table by its header row, then read its body.
  const headerIdx = used.findIndex((r) => String(r[0]) === "Income Category" && String(r[4]) === "Counts As");
  assert.ok(headerIdx >= 0, "could not find classified income table header");
  const body = used.slice(headerIdx + 1).filter((r) => String(r[0]).trim() !== "" && String(r[0]) !== "No classified inflows");

  // Business income row exists, amount > 0, counts as business income.
  const businessRow = body.find((r) => String(r[0]) === "Business income");
  assert.ok(businessRow, `expected a Business income row in ${JSON.stringify(body.map((r) => String(r[0])))}`);
  assert.ok(Number(businessRow[3]) > 0, `Business income amount should be > 0, got ${businessRow[3]}`);
  assert.equal(String(businessRow[4]), "Business income", "Business income must count as business income");

  // Every non-Business-income classified row is excluded.
  for (const r of body) {
    if (String(r[0]) !== "Business income") {
      assert.equal(String(r[4]), "Excluded", `non-business category ${r[0]} must be Excluded`);
    }
  }

  // Conditional category checks based on what the data actually contained.
  const transferRow = body.find((r) => String(r[0]) === "Internal transfer");
  if (transferRow) assert.equal(String(transferRow[4]), "Excluded", "Internal transfer must be Excluded");
  const refundRow = body.find((r) => String(r[0]) === "Refund / reimbursement");
  if (refundRow) assert.equal(String(refundRow[1]), "Pending netting (SP3)", "Refund treatment must be Pending netting (SP3)");

  // Inflow ledger rows reflect the income category.
  const txSheet = wb.worksheets.items.find((s) => s.name === "Transactions_Normalized");
  const txRows = txSheet.getUsedRange().values.slice(4);
  const inflowCategories = txRows.filter((r) => String(r[5]) === "inflow").map((r) => String(r[6]));
  assert.ok(inflowCategories.includes("Business income"), `expected an inflow ledger row categorized as Business income, got ${JSON.stringify([...new Set(inflowCategories)])}`);

  // Cover business-income total present and positive.
  const coverRows = wb.worksheets.items.find((s) => s.name === "Cover").getUsedRange().values;
  const coverBiz = coverRows.find((r) => String(r[0]) === "Business income (classified, preliminary)");
  assert.ok(coverBiz, "Cover missing classified business-income metric");
  assert.ok(Number(coverBiz[1]) > 0, `Cover business income should be > 0, got ${coverBiz[1]}`);
});

test("SP3 e2e: a refund inflow nets into its target expense category and never pollutes Expense_Summary", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "income-netting-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { files } = generate({});
  await execFileAsync("node", [e2eScripts("init-project.mjs"), "--project", project, "--tax-year", "2025"]);
  for (const f of files) {
    const abs = join(project, "sources", E2E_KIND[f.account], f.name);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.content);
  }
  const mappings = files.map((f) => ({ source: `sources/${E2E_KIND[f.account]}/${f.name}`, ...FORMAT_PROFILES.default[f.account].mapping }));
  await execFileAsync("node", [e2eScripts("scan-sources.mjs"), "--project", project]);
  await execFileAsync("node", [e2eScripts("generate-adaptation-tasks.mjs"), "--project", project]);
  await writeFile(join(project, "work", "source_mappings.jsonl"), mappings.map((m) => JSON.stringify(m)).join("\n") + "\n");
  await execFileAsync("node", [e2eScripts("adapt-sources.mjs"), "--project", project, "--tax-year", "2025"]);
  await execFileAsync("node", [e2eScripts("import-structured.mjs"), "--project", project]);
  await execFileAsync("node", [e2eScripts("generate-classification-tasks.mjs"), "--project", project]);

  // Expense classification (keeps validation green).
  const expenseTasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const expenseBatches = expenseTasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "income-export-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x) => {
      const [cat, bu] = e2eClassify(x.merchant, x.memo || "");
      return { tx_id: x.tx_id, proposed_category: cat, proposed_business_use_pct: bu, confidence: 0.9, grounding_id: E2E_GROUNDING[cat], reason: `agent: ${cat}`, needs_user_question: false, question: "" };
    }),
  }));
  await writeFile(join(project, "work", "classification_proposals.jsonl"), expenseBatches.map((b) => JSON.stringify(b)).join("\n") + "\n");

  // Income classification — make the single "Office Depot" inflow a refund netting against
  // "Office/software" (an expense category with ample deductible spend, so net stays >= 0).
  const TARGET = "Office/software";
  let refundCount = 0;
  const incomeTasks = (await readFile(join(project, "work", "income_classification_tasks.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const incomeBatches = incomeTasks.map((tk) => ({
    batch_id: tk.batch_id, task_digest: tk.task_digest,
    model_context: { prompt_version: "income-test", taxonomy_version: tk.taxonomy_version },
    proposals: tk.transactions.map((x) => {
      if (/office depot/i.test(x.merchant || "")) {
        refundCount += 1;
        return { tx_id: x.tx_id, proposed_income_category: "Refund / reimbursement", confidence: 0.85, grounding_id: INCOME_GROUNDING["Refund / reimbursement"], reason: "refund", needs_user_question: false, question: "", nets_against_category: TARGET };
      }
      const cat = classifyIncome(x.merchant, x.memo || "");
      return { tx_id: x.tx_id, proposed_income_category: cat, confidence: 0.85, grounding_id: INCOME_GROUNDING[cat], reason: `income: ${cat}`, needs_user_question: false, question: "", nets_against_category: "" };
    }),
  }));
  await writeFile(join(project, "work", "income_classification_proposals.jsonl"), incomeBatches.map((b) => JSON.stringify(b)).join("\n") + "\n");
  assert.equal(refundCount, 1, "fixture must contain exactly one Office Depot refund inflow");

  await execFileAsync("node", [e2eScripts("import-classification-proposals.mjs"), "--project", project]);

  const val = await new Promise((r) => execFile("node", [e2eScripts("validate-package.mjs"), "--project", project], (e, so) => r({ stdout: so ?? "" })));
  const report = JSON.parse(val.stdout);
  const blockerCodes = (report.blockers ?? []).map((b) => b.code);
  assert.ok(!blockerCodes.some((c) => c.startsWith("income_")), `income blocker present: ${JSON.stringify(blockerCodes)}`);

  await new Promise((r) => execFile("node", [e2eScripts("export-package.mjs"), "--project", project], () => r()));

  // export-package only emits when validation passes — the file's presence proves it.
  const xlsxBytes = await readFile(join(project, "output", "cpa_bookkeeping_package_2025.xlsx"));
  const wb = await SpreadsheetFile.importXlsx(new FileBlob(xlsxBytes, XLSX));

  // Expense_Summary: target row nets the refund; Net Deductible = Gross Deductible - Refunds Applied.
  const expSheet = wb.worksheets.items.find((s) => s.name === "Expense_Summary");
  const expUsed = expSheet.getUsedRange().values;
  const expHeaderIdx = expUsed.findIndex((r) => String(r[0]) === "Category" && String(r[6]) === "Net Deductible");
  assert.ok(expHeaderIdx >= 0, "could not find Expense_Summary header");
  const expBody = expUsed.slice(expHeaderIdx + 1).filter((r) => String(r[0]).trim() !== "");
  const targetRow = expBody.find((r) => String(r[0]) === TARGET);
  assert.ok(targetRow, `expected an Expense_Summary row for ${TARGET}`);
  assert.ok(Number(targetRow[5]) > 0, `Refunds Applied should be > 0, got ${targetRow[5]}`);
  assert.equal(Number(targetRow[6]), Number(targetRow[4]) - Number(targetRow[5]), "Net Deductible must equal Gross Deductible - Refunds Applied");

  // Income categories must never appear as Expense_Summary rows.
  const expCategories = expBody.map((r) => String(r[0]));
  assert.ok(!expCategories.includes("Business income"), "income category leaked into Expense_Summary");
  assert.ok(!expCategories.includes("Refund / reimbursement"), "refund category leaked into Expense_Summary");

  // Income_Summary classified section carries the SUMMARY netting status, not a per-target label.
  const incFlat = wb.worksheets.items.find((s) => s.name === "Income_Summary").getUsedRange().values
    .map((r) => r.map((c) => String(c)).join("|")).join("\n");
  assert.ok(/Netted into expense categories|Partially netted/.test(incFlat), "Income_Summary missing netting summary status");
});

// --- SP3 Task 2: nets_against_category column ---

test("income_classifications persists nets_against_category", () => {
  const db = freshDb();
  db.exec(`INSERT INTO source_documents (
    source_id, file_name, doc_type, institution, platform, account_last4,
    tax_year, period_start, period_end, hash, extraction_status, row_count, version
  ) VALUES (
    'src1','bank.csv','bank','Chase','','',
    2025,'2025-01-01','2025-12-31','h1','loaded',1,1
  )`);
  db.exec(`INSERT INTO ledger_transactions (
    tx_id, source_id, source_location, transaction_date, post_date,
    amount, direction, payee, memo, account, normalized_payee,
    duplicate_group_id, extraction_confidence, external_ref
  ) VALUES (
    'tx1','src1','r1','2025-03-01','2025-03-01',
    5000,'inflow','BROKERAGE LLC','commission','Checking','BROKERAGE LLC',
    '',1,NULL
  )`);
  insertIncomeClassification(db, {
    txId: "tx1", incomeCategory: "Refund / reimbursement",
    scheduleCLineStaging: "Pending netting (SP3)", includedInIncome: 0,
    groundingId: "g1", confidence: 0.75, reviewStatus: "Needs review",
    reviewReason: "Refund.", netsAgainstCategory: "Office/software",
  });
  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows[0].nets_against_category, "Office/software");
});

test("nets_against_category defaults to empty string when omitted", () => {
  const db = freshDb();
  db.exec(`INSERT INTO source_documents (
    source_id, file_name, doc_type, institution, platform, account_last4,
    tax_year, period_start, period_end, hash, extraction_status, row_count, version
  ) VALUES (
    'src1','bank.csv','bank','Chase','','',
    2025,'2025-01-01','2025-12-31','h1','loaded',1,1
  )`);
  db.exec(`INSERT INTO ledger_transactions (
    tx_id, source_id, source_location, transaction_date, post_date,
    amount, direction, payee, memo, account, normalized_payee,
    duplicate_group_id, extraction_confidence, external_ref
  ) VALUES (
    'tx1','src1','r1','2025-03-01','2025-03-01',
    5000,'inflow','BROKERAGE LLC','commission','Checking','BROKERAGE LLC',
    '',1,NULL
  )`);
  insertIncomeClassification(db, {
    txId: "tx1", incomeCategory: "Business income",
    scheduleCLineStaging: "Schedule C - Gross receipts (Line 1)", includedInIncome: 1,
    groundingId: "g1", confidence: 0.75, reviewStatus: "Needs review", reviewReason: "",
  });
  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows[0].nets_against_category, "");
});

// --- SP3 Task 3: nets_against_category field validation and persistence in the importer ---

test("refund proposal with a valid target writes nets_against_category", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, { incomeCategory: "Refund / reimbursement", groundingId: "irs_recordkeeping_page", netsAgainstCategory: "Office/software" });
  await importIncomeClassificationProposals(db, { project, taxYear: 2025 });
  const rows = listIncomeClassifications(db, { taxYear: 2025 });
  assert.equal(rows[0].income_category, "Refund / reimbursement");
  assert.equal(rows[0].nets_against_category, "Office/software");
});

test("refund proposal with empty target stays a holding line", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, { incomeCategory: "Refund / reimbursement", groundingId: "irs_recordkeeping_page", netsAgainstCategory: "" });
  await importIncomeClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(listIncomeClassifications(db, { taxYear: 2025 })[0].nets_against_category, "");
});

test("refund proposal with an invalid target is rejected", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, { incomeCategory: "Refund / reimbursement", groundingId: "irs_recordkeeping_page", netsAgainstCategory: "Personal/non-deductible" });
  await assert.rejects(() => importIncomeClassificationProposals(db, { project, taxYear: 2025 }), /refund target/i);
  assert.equal(listIncomeClassifications(db, { taxYear: 2025 }).length, 0);
});

test("non-refund proposal with a non-empty target is rejected", async (t) => {
  const { project, db } = await incomeProject(t);
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, { incomeCategory: "Business income", groundingId: "irs_2025_schedule_c_instructions", netsAgainstCategory: "Office/software" });
  await assert.rejects(() => importIncomeClassificationProposals(db, { project, taxYear: 2025 }), /nets against|non-refund/i);
});

// --- SP3 Task 4: over-netting flag ---

test("refund exceeding its target category deductible flags a CPA review item", async (t) => {
  const { project, db } = await incomeProject(t);
  // Small outflow classified to Office/software ($50 deductible).
  insertLedgerTransaction(db, { txId: "out1", sourceId: "src1", sourceLocation: "sources/bank/bank.csv#row=2",
    transactionDate: "2025-02-01", postDate: "2025-02-01", amount: 50, direction: "outflow",
    payee: "STAPLES", memo: "", account: "Checking", normalizedPayee: "STAPLES", duplicateGroupId: "", extractionConfidence: 1 });
  insertExpenseClassification(db, { txId: "out1", prelimCategory: "Office/software",
    scheduleCLineStaging: "Schedule C - Office expense", businessUsePct: 100, deductibleStagingAmount: 50,
    personalAmount: 0, ruleId: "r1", groundingId: "irs_2025_schedule_c_instructions", confidence: 0.95, reviewStatus: "Ready", reviewReason: "" });
  // in1 is a $5000 inflow — classify it as a refund netting against Office/software (5000 >> 50).
  await generateIncomeClassificationTasks(db, { project, taxYear: 2025 });
  await writeIncomeProposal(project, { incomeCategory: "Refund / reimbursement", groundingId: "irs_recordkeeping_page", netsAgainstCategory: "Office/software" });
  await importIncomeClassificationProposals(db, { project, taxYear: 2025 });
  const reviews = listReviewItems(db);
  assert.ok(reviews.some((r) => r.object_id === "Office/software" && /exceed|over-net|netting/i.test(`${r.reason || ""} ${r.question || ""}`)),
    `expected an over-netting review item, got ${JSON.stringify(reviews.map((r) => r.object_id))}`);
});
