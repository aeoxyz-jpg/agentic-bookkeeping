import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SpreadsheetFile, Workbook } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";
import { validatePackage } from "../../skills/agentic-bookkeeping/scripts/lib/package-validation.mjs";
import { importStructuredSources } from "../../skills/agentic-bookkeeping/scripts/lib/structured-importer.mjs";
import { generateClassificationTasks } from "../../skills/agentic-bookkeeping/scripts/lib/classification-tasks.mjs";
import { importClassificationProposals } from "../../skills/agentic-bookkeeping/scripts/lib/proposal-importer.mjs";
import { createBookkeepingStore, insertIncomeClassification } from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";

const CLI = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "validate-package.mjs");
const CORE_TABLES = [
  "source_documents",
  "ledger_transactions",
  "income_items",
  "expense_classifications",
  "classification_proposals",
  "review_items",
  "grounding_rules",
  "audit_events",
];

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function csv(rows = [
  ["2025-01-10", "0.10", "Vendor A", "Checking", "Advertising", "100", "outflow"],
  ["2025-01-11", "0.20", "Vendor B", "Checking", "Advertising", "100", "outflow"],
]) {
  return Buffer.from([
    "date,amount,payee,account,category,business_use_pct,direction",
    ...rows.map((row) => row.map((value) => JSON.stringify(String(value))).join(",")),
    "",
  ].join("\n"));
}

function incomeCsv({
  amount = "100.00",
  grossReceipts = "1000.00",
  refunds = "900.00",
  fees = "0.00",
  netDeposit = "100.00",
  includeComponents = true,
} = {}) {
  const baseHeaders = ["date", "amount", "payee", "account", "category", "business_use_pct", "direction"];
  const baseValues = ["2025-01-10", amount, "Client deposit", "Checking", "Advertising", "0", "inflow"];
  const headers = includeComponents
    ? [...baseHeaders, "gross_receipts", "refunds", "fees", "net_deposit"]
    : baseHeaders;
  const values = includeComponents
    ? [...baseValues, grossReceipts, refunds, fees, netDeposit]
    : baseValues;
  return Buffer.from(`${headers.join(",")}\n${values.join(",")}\n`);
}

function insertIncome(db, values = {}) {
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  db.prepare(`INSERT INTO income_items
    (income_id, source_id, payer, platform, gross_receipts, refunds, fees,
     net_deposit, deposit_account)
    VALUES ('income_components', ?, 'Client', 'ACH', ?, ?, ?, ?, 'Checking')`)
    .run(sourceId, values.grossReceipts ?? 1000, values.refunds ?? 900,
      values.fees ?? 0, values.netDeposit ?? 100);
}

async function projectFixture(t, { rows, category = "bank", accept = true, sourceBytes } = {}) {
  const project = await mkdtemp(join(tmpdir(), "package-validation-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const directory of [
    "profile", "work", "output", "sources/bank", "sources/cards", "sources/income",
    "sources/tax_forms", "sources/receipts", "sources/mileage", "sources/home_office",
  ]) {
    await mkdir(join(project, directory), { recursive: true });
  }
  await writeFile(join(project, "profile", "business-profile.json"), '{"taxYear":2025,"status":"complete"}\n');
  const bytes = sourceBytes ?? csv(rows);
  const relativePath = `sources/${category}/activity.csv`;
  await writeFile(join(project, relativePath), bytes);
  await writeFile(join(project, "work", "source_inventory.json"), `${JSON.stringify({
    generatedAt: "2026-06-18T00:00:00.000Z",
    sources: [{
      path: relativePath,
      hash: digest(bytes),
      size: bytes.length,
      ext: ".csv",
      numericEligible: true,
    }],
  }, null, 2)}\n`);
  const database = join(project, "work", "bookkeeping.sqlite");
  const db = createBookkeepingStore(database);
  await importStructuredSources(db, { project, taxYear: 2025 });
  if (accept) {
    db.prepare("UPDATE expense_classifications SET review_status = 'Accepted', review_reason = ''").run();
    db.prepare("DELETE FROM review_items").run();
  }
  return { project, database, db, sourcePath: join(project, relativePath), bytes };
}

async function xlsxProjectFixture(t) {
  const project = await mkdtemp(join(tmpdir(), "package-validation-xlsx-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const directory of ["profile", "work", "sources/cards"]) {
    await mkdir(join(project, directory), { recursive: true });
  }
  await writeFile(join(project, "profile", "business-profile.json"), '{"taxYear":2025,"status":"complete"}\n');
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add("Transactions");
  sheet.getRange("A1:G2").values = [
    ["date", "amount", "payee", "account", "category", "business_use_pct", "direction"],
    [45667, 0.3, "Vendor", "Card", "Advertising", 100, "outflow"],
  ];
  const blob = await SpreadsheetFile.exportXlsx(workbook);
  const bytes = Buffer.from(blob.data);
  const relativePath = "sources/cards/activity.xlsx";
  await writeFile(join(project, relativePath), bytes);
  await writeFile(join(project, "work", "source_inventory.json"), JSON.stringify({
    sources: [{ path: relativePath, hash: digest(bytes), size: bytes.length, ext: ".xlsx", numericEligible: true }],
  }));
  const db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
  await importStructuredSources(db, { project, taxYear: 2025 });
  db.prepare("UPDATE expense_classifications SET review_status = 'Accepted', review_reason = ''").run();
  db.prepare("DELETE FROM review_items").run();
  return { project, db };
}

function counts(db) {
  return Object.fromEntries(CORE_TABLES.map((table) => [
    table,
    db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
  ]));
}

async function reports(project) {
  return {
    json: JSON.parse(await readFile(join(project, "work", "validation_report.json"), "utf8")),
    markdown: await readFile(join(project, "work", "validation_report.md"), "utf8"),
  };
}

async function committedReports(project) {
  const work = join(project, "work");
  const manifest = JSON.parse(await readFile(join(work, "validation_report_manifest.json"), "utf8"));
  const jsonBytes = await readFile(join(work, manifest.json_path));
  const markdownBytes = await readFile(join(work, manifest.markdown_path));
  assert.equal(digest(jsonBytes), manifest.json_sha256);
  assert.equal(digest(markdownBytes), manifest.markdown_sha256);
  return {
    manifest,
    json: JSON.parse(jsonBytes),
    markdown: markdownBytes.toString("utf8"),
  };
}

function markdownJson(markdown) {
  const match = markdown.match(/## Structured report\n\n```json\n([\s\S]*?)\n```/);
  assert.ok(match, "Markdown must contain a stable structured JSON report");
  return JSON.parse(match[1]);
}

function databaseSnapshot(database) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const master = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
    const tables = master.filter((row) => row.type === "table").map((row) => row.name);
    return {
      master,
      userVersion: db.prepare("PRAGMA user_version").get().user_version,
      contents: Object.fromEntries(tables.map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ])),
    };
  } finally {
    db.close();
  }
}

async function databaseFileSet(database) {
  const result = {};
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = `${database}${suffix}`;
    try {
      const entry = await stat(path);
      const bytes = await readFile(path);
      result[suffix || "main"] = {
        exists: true,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        hash: digest(bytes),
      };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      result[suffix || "main"] = { exists: false };
    }
  }
  return result;
}

function interceptQuery(db, pattern, transform) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      if (!pattern.test(sql)) return statement;
      return {
        all(...args) { return transform(statement.all(...args)); },
        get(...args) { return statement.get(...args); },
      };
    },
  };
}

function blockerCodes(result) {
  return new Set(result.blockers.map((item) => item.code));
}

async function seedProposalArtifacts(project, db, { status = "accepted", persisted = {} } = {}) {
  const txId = db.prepare("SELECT tx_id FROM ledger_transactions ORDER BY tx_id LIMIT 1").get().tx_id;
  db.prepare("UPDATE expense_classifications SET review_status = 'Ready', review_reason = '' WHERE tx_id = ?").run(txId);
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const tasks = (await readFile(join(project, "work/classification_tasks.jsonl"), "utf8"))
    .trim().split("\n").filter(Boolean).map(JSON.parse);
  const task = tasks.find((item) => item.transactions.some((transaction) => transaction.tx_id === txId));
  assert.ok(task, "canonical generated task must contain the selected transaction");
  const taskDigest = task.task_digest;
  const batchId = task.batch_id;
  const modelContext = { prompt_version: "classification-v1", taxonomy_version: "schedule-c-v1" };
  const proposal = {
    tx_id: txId,
    proposed_category: "Advertising",
    proposed_business_use_pct: 100,
    confidence: 0.99,
    grounding_id: "irs_2025_schedule_c_instructions",
    reason: "Source-supported advertising expense.",
    needs_user_question: status === "review-routed",
    question: status === "review-routed" ? "Confirm this classification." : "",
  };
  await writeFile(join(project, "work/classification_proposals.jsonl"), `${JSON.stringify({
    batch_id: batchId,
    task_digest: taskDigest,
    model_context: modelContext,
    proposals: [proposal],
  })}\n`);
  await importClassificationProposals(db, { project, taxYear: 2025 });
  const validationArtifact = JSON.parse(await readFile(join(project, "work/classification_proposal_validation.json"), "utf8"));
  assert.equal(validationArtifact.status, "passed");
  assert.equal(validationArtifact.taxYear, 2025);
  assert.equal(validationArtifact.batchCount, 1);
  assert.equal(validationArtifact.proposalCount, 1);
  const stored = {
    proposedCategory: proposal.proposed_category,
    proposedBusinessUsePct: proposal.proposed_business_use_pct,
    confidence: proposal.confidence,
    groundingId: proposal.grounding_id,
    reason: proposal.reason,
    needsUserQuestion: 0,
    question: proposal.question,
    modelContext: JSON.stringify(modelContext),
    ...persisted,
  };
  if (Object.keys(persisted).length) {
    db.prepare(`UPDATE classification_proposals SET proposed_category = ?,
      proposed_business_use_pct = ?, confidence = ?, grounding_id = ?, reason = ?,
      needs_user_question = ?, question = ?, model_context = ? WHERE tx_id = ?`)
      .run(stored.proposedCategory, stored.proposedBusinessUsePct, stored.confidence,
        stored.groundingId, stored.reason, stored.needsUserQuestion, stored.question,
        stored.modelContext, txId);
  }
  assert.equal(db.prepare("SELECT status FROM classification_proposals WHERE tx_id = ?").get(txId).status, status);
  return { txId, taskDigest, batchId, proposal, modelContext };
}

test("valid committed project passes with agreeing auditable reports and no core mutations", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const before = counts(db);

  const result = await validatePackage(db, { project, taxYear: 2025 });
  const written = await reports(project);

  assert.equal(result.status, "passed", JSON.stringify(result.blockers));
  assert.equal(result.blockers.length, 0);
  assert.equal(written.json.status, "passed");
  assert.match(written.markdown, /Status: PASSED/);
  assert.match(result.run_id, /^validation_2025_[a-f0-9]{16}$/);
  assert.equal(result.tax_year, 2025);
  assert.ok(Number.isNaN(Date.parse(result.generated_at)) === false);
  assert.deepEqual(counts(db), before);
  assert.equal(new Set(result.checks.map((check) => check.check_id)).size, result.checks.length);
  assert.ok(result.checks.every((check) => Array.isArray(check.evidence_refs)));
  assert.equal(result.checks.find((check) => check.check_id === "ledger.global").variance.amount_cents, "0");
  assert.equal(result.checks.find((check) => check.check_id === "income.tieout").status, "not_applicable");
  assert.equal(result.checks.find((check) => check.check_id === "proposals.committed").status, "not_applicable");
});

test("independent XLSX validation handles bounded workbook rows and Excel serial dates", async (t) => {
  const { project, db } = await xlsxProjectFixture(t);
  t.after(() => db.close());
  const result = await validatePackage(db, { project, taxYear: 2025 });
  assert.equal(result.status, "passed");
  assert.equal(result.checks.find((item) => item.check_id === "ledger.global").expected.amount_cents, "-30");
});

test("source inventory integrity fails on current hash and size changes", async (t) => {
  const { project, db, sourcePath } = await projectFixture(t);
  t.after(() => db.close());
  await writeFile(sourcePath, csv([["2025-01-10", "9.99", "Changed", "Checking", "Advertising", "100", "outflow"]]));
  const result = await validatePackage(db, { project });
  assert.equal(result.status, "failed");
  assert.ok(blockerCodes(result).has("source_integrity_mismatch"));
  assert.equal((await reports(project)).json.status, "failed");
});

test("source_documents independently enforce hash, presence, extras, and per-source row count", async (t) => {
  for (const [name, mutate, code] of [
    ["hash", (db) => db.prepare("UPDATE source_documents SET hash = ?").run("0".repeat(64)), "source_hash_mismatch"],
    ["row count", (db) => db.prepare("UPDATE source_documents SET row_count = row_count + 1").run(), "source_row_count_mismatch"],
    ["missing", (db) => { db.exec("PRAGMA foreign_keys = OFF"); db.prepare("DELETE FROM source_documents").run(); }, "missing_sqlite_source"],
    ["extra", (db) => db.prepare(`INSERT INTO source_documents
      (source_id, file_name, doc_type, institution, platform, tax_year, period_start,
       period_end, hash, extraction_status, row_count)
      VALUES ('src_extra', 'extra.csv', 'bank_csv', 'bank', 'sources/bank/extra.csv',
       2025, '2025-01-01', '2025-12-31', ?, 'loaded', 0)`).run("f".repeat(64)), "extra_sqlite_source"],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      mutate(db);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has(code));
      assert.equal(result.checks.find((item) => item.check_id === "source.sqlite").status, "failed");
    });
  }
});

test("inventory rejects duplicates, false eligibility, no numeric source, and source path symlinks", async (t) => {
  for (const [name, mutate, code] of [
    ["duplicate", async ({ project }) => {
      const path = join(project, "work/source_inventory.json");
      const inventory = JSON.parse(await readFile(path, "utf8"));
      inventory.sources.push({ ...inventory.sources[0] });
      await writeFile(path, JSON.stringify(inventory));
    }, "inventory_malformed"],
    ["eligibility", async ({ project }) => {
      const path = join(project, "work/source_inventory.json");
      const inventory = JSON.parse(await readFile(path, "utf8"));
      inventory.sources[0].numericEligible = false;
      await writeFile(path, JSON.stringify(inventory));
    }, "inventory_malformed"],
    ["no numeric", async ({ project, bytes }) => {
      await writeFile(join(project, "sources/receipts/evidence.csv"), bytes);
      await writeFile(join(project, "work/source_inventory.json"), JSON.stringify({ sources: [{
        path: "sources/receipts/evidence.csv", hash: digest(bytes), size: bytes.length,
        ext: ".csv", numericEligible: false,
      }] }));
    }, "missing_structured_source"],
    ["symlink", async ({ project, sourcePath, bytes }) => {
      const outside = join(project, "outside-source.csv");
      await writeFile(outside, bytes);
      await rm(sourcePath);
      await symlink(outside, sourcePath);
    }, "source_path_unsafe"],
  ]) {
    await t.test(name, async (t) => {
      const fixture = await projectFixture(t);
      t.after(() => fixture.db.close());
      await mutate(fixture);
      const result = await validatePackage(fixture.db, { project: fixture.project });
      assert.ok(blockerCodes(result).has(code));
      assert.equal(result.checks.find((item) => item.check_id === "inventory.integrity").status, "failed");
    });
  }
});

test("source-to-SQLite catches row-count and amount drift", async (t) => {
  for (const [name, mutate, code] of [
    ["row count", (db) => db.prepare("UPDATE source_documents SET row_count = row_count + 1").run(), "source_row_count_mismatch"],
    ["amount", (db) => db.prepare("UPDATE ledger_transactions SET amount = amount + 1 WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run(), "source_amount_mismatch"],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      mutate(db);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has(code));
    });
  }
});

test("raw source versus ledger row count fails when a source-linked ledger row is added", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  db.prepare(`INSERT INTO ledger_transactions
    (tx_id, source_id, source_location, transaction_date, post_date, amount,
     direction, payee, memo, account, normalized_payee, extraction_confidence)
    VALUES ('tx_extra_ledger', ?, 'injected#row=99', '2025-01-12', '2025-01-12',
      0.30, 'outflow', 'Extra', '', 'Checking', 'EXTRA', 1)`).run(sourceId);
  db.prepare(`INSERT INTO expense_classifications
    (tx_id, prelim_category, schedule_c_line_staging, business_use_pct,
     deductible_staging_amount, personal_amount, rule_id, grounding_id,
     confidence, review_status)
    VALUES ('tx_extra_ledger', 'Advertising', 'Schedule C - Advertising', 100,
      0.30, 0, 'rule_advertising', 'irs_2025_schedule_c_instructions', 1, 'Accepted')`).run();

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("source_row_count_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "source.sqlite").status, "failed");
  assert.equal(db.prepare("SELECT row_count FROM source_documents").get().row_count, 2);
});

test("account-month aggregation catches drift independently of grand totals", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  db.prepare("UPDATE ledger_transactions SET account = 'Other account' WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run();
  const result = await validatePackage(db, { project });
  assert.ok(blockerCodes(result).has("account_month_mismatch"));
});

test("classification checks reject missing detail, category mapping drift, and inflow expense allocation", async (t) => {
  for (const [name, options, mutate, code] of [
    ["missing", {}, (db) => db.prepare("DELETE FROM expense_classifications WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run(), "missing_classification"],
    ["category", {}, (db) => db.prepare("UPDATE expense_classifications SET schedule_c_line_staging = 'Wrong line' WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run(), "category_tax_line_mismatch"],
    ["inflow", { rows: [["2025-01-10", "10.00", "Deposit", "Checking", "Advertising", "100", "inflow"]] }, (db) => db.prepare("UPDATE expense_classifications SET review_status = 'Accepted', deductible_staging_amount = 10, personal_amount = 0").run(), "inflow_expense_allocation"],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t, options);
      t.after(() => db.close());
      mutate(db);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has(code));
    });
  }
});

test("outflow deductible plus personal allocation must tie in integer cents", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  db.prepare(`UPDATE expense_classifications
    SET deductible_staging_amount = deductible_staging_amount + 0.01
    WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)`).run();
  const result = await validatePackage(db, { project });
  assert.ok(blockerCodes(result).has("classification_allocation_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "category_tax_line.tieout").status, "failed");
});

test("independent SQL category grouping mismatch fails its own check", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const intercepted = interceptQuery(db, /validation_category_detail_path/, (rows) => rows.map((row, index) => index ? row : { ...row, deductible_staging_amount: row.deductible_staging_amount + 1 }));
  const result = await validatePackage(intercepted, { project });
  assert.ok(blockerCodes(result).has("category_detail_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "category_tax_line.tieout").status, "failed");
});

test("income equation mismatch blocks validation", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  db.prepare(`INSERT INTO income_items
    (income_id, source_id, payer, platform, gross_receipts, refunds, fees, net_deposit, deposit_account)
    VALUES ('income_bad', ?, 'Client', 'ACH', 100, 10, 5, 90, 'Checking')`).run(sourceId);
  const result = await validatePackage(db, { project });
  assert.ok(blockerCodes(result).has("income_equation_mismatch"));
});

test("declared income source/account mapping without a ledger inflow is a blocker", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  db.prepare(`INSERT INTO income_items
    (income_id, source_id, payer, platform, gross_receipts, refunds, fees, net_deposit, deposit_account)
    VALUES ('income_unmapped', ?, 'Client', 'ACH', 100, 0, 0, 100, 'Checking')`).run(sourceId);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("income_deposit_missing"));
  assert.equal(result.checks.find((item) => item.check_id === "income.tieout").status, "failed");
});

test("income deposit mapping compares both cents and deposit count", async (t) => {
  const { project, db } = await projectFixture(t, { rows: [
    ["2025-01-10", "40.00", "Deposit A", "Checking", "Advertising", "0", "inflow"],
    ["2025-01-11", "60.00", "Deposit B", "Checking", "Advertising", "0", "inflow"],
  ] });
  t.after(() => db.close());
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  db.prepare(`INSERT INTO income_items
    (income_id, source_id, payer, platform, gross_receipts, refunds, fees, net_deposit, deposit_account)
    VALUES ('income_count', ?, 'Client', 'ACH', 100, 0, 0, 100, 'Checking')`).run(sourceId);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("income_deposit_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "income.tieout").status, "failed");
});

test("eligible income rows require income_items while absent income remains not applicable", async (t) => {
  const income = await projectFixture(t, { category: "income" });
  t.after(() => income.db.close());
  const failed = await validatePackage(income.db, { project: income.project });
  assert.ok(blockerCodes(failed).has("missing_income_items"));

  const absent = await projectFixture(t);
  t.after(() => absent.db.close());
  const notApplicable = await validatePackage(absent.db, { project: absent.project });
  assert.equal(notApplicable.checks.find((item) => item.check_id === "income.tieout").status, "not_applicable");
});

test("income source components tie gross, refunds, fees, and net separately to DB and ledger", async (t) => {
  const { project, db } = await projectFixture(t, {
    category: "income",
    sourceBytes: incomeCsv(),
  });
  t.after(() => db.close());
  insertIncome(db);

  const result = await validatePackage(db, { project });

  assert.equal(result.status, "passed", JSON.stringify(result.blockers));
  const incomeCheck = result.checks.find((item) => item.check_id === "income.tieout");
  assert.equal(incomeCheck.status, "matched");
  assert.deepEqual(incomeCheck.expected.source_components, {
    count: 1,
    gross_receipts_cents: "100000",
    refunds_cents: "90000",
    fees_cents: "0",
    net_deposit_cents: "10000",
  });
});

test("net-only income source cannot substantiate large gross and refund components", async (t) => {
  const { project, db } = await projectFixture(t, {
    category: "income",
    sourceBytes: incomeCsv({ amount: "100.00", includeComponents: false }),
  });
  t.after(() => db.close());
  insertIncome(db, { grossReceipts: 1_000_000, refunds: 999_900, fees: 0, netDeposit: 100 });

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("income_source_components_missing"));
  assert.equal(result.checks.find((item) => item.check_id === "income.tieout").status, "failed");
});

test("income source and DB component mismatch blocks even when net deposit ties", async (t) => {
  const { project, db } = await projectFixture(t, {
    category: "income",
    sourceBytes: incomeCsv(),
  });
  t.after(() => db.close());
  insertIncome(db, { grossReceipts: 1_000_000, refunds: 999_900, fees: 0, netDeposit: 100 });

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("income_component_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "income.tieout").status, "failed");
});

test("income item-level component drift cannot cancel inside matching aggregates", async (t) => {
  const headers = "date,amount,payee,account,category,business_use_pct,direction,gross_receipts,refunds,fees,net_deposit";
  const sourceBytes = Buffer.from([
    headers,
    "2025-01-10,100.00,Client A,Checking,Advertising,0,inflow,1000.00,900.00,0.00,100.00",
    "2025-01-11,100.00,Client B,Checking,Advertising,0,inflow,2000.00,1900.00,0.00,100.00",
    "",
  ].join("\n"));
  const { project, db } = await projectFixture(t, { category: "income", sourceBytes });
  t.after(() => db.close());
  const sourceId = db.prepare("SELECT source_id FROM source_documents").get().source_id;
  const insert = db.prepare(`INSERT INTO income_items
    (income_id, source_id, payer, platform, gross_receipts, refunds, fees,
     net_deposit, deposit_account) VALUES (?, ?, ?, 'ACH', 1500, 1400, 0, 100, 'Checking')`);
  insert.run("income_a", sourceId, "Client A");
  insert.run("income_b", sourceId, "Client B");

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("income_component_mismatch"));
});

test("proposal validation must be a standalone committed passed run when task artifacts exist", async (t) => {
  for (const [name, artifact] of [
    ["missing", null],
    ["pending", { status: "pending_outer_transaction", taxYear: 2025 }],
    ["failed", { status: "failed", taxYear: 2025, errors: ["bad proposal"] }],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      const txId = db.prepare("SELECT tx_id FROM ledger_transactions ORDER BY tx_id LIMIT 1").get().tx_id;
      db.prepare("UPDATE expense_classifications SET review_status = 'Ready' WHERE tx_id = ?").run(txId);
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      if (artifact) await writeFile(join(project, "work", "classification_proposal_validation.json"), `${JSON.stringify(artifact)}\n`);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has("proposal_validation_not_passed"));
    });
  }
});

test("canonical generated tasks and standalone imported proposals pass provenance validation", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  await seedProposalArtifacts(project, db);
  const result = await validatePackage(db, { project });
  assert.equal(result.status, "passed");
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "matched");
});

test("persisted proposal outcomes must still match the current proposal artifact", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db);
  await writeFile(join(project, "work", "classification_proposals.jsonl"), `${JSON.stringify({
    batch_id: seeded.batchId,
    task_digest: seeded.taskDigest,
    model_context: seeded.modelContext,
    proposals: [],
  })}\n`);

  const result = await validatePackage(db, { project });
  assert.ok(blockerCodes(result).has("proposal_artifact_mismatch"));
});

test("full proposal fields and model context must match persisted content", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  await seedProposalArtifacts(project, db, { persisted: {
    reason: "Content drift with the same proposal and transaction IDs.",
    question: "Unexpected question drift",
    needsUserQuestion: 1,
    modelContext: JSON.stringify({ prompt_version: "changed", taxonomy_version: "schedule-c-v1" }),
  } });

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("proposal_content_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("coherently altered task, proposal, and persisted digests cannot replace current provenance", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  await seedProposalArtifacts(project, db);
  const forgedDigest = "b".repeat(64);
  const taskPath = join(project, "work/classification_tasks.jsonl");
  const proposalPath = join(project, "work/classification_proposals.jsonl");
  const task = JSON.parse((await readFile(taskPath, "utf8")).trim());
  const proposal = JSON.parse((await readFile(proposalPath, "utf8")).trim());
  task.task_digest = forgedDigest;
  proposal.task_digest = forgedDigest;
  await writeFile(taskPath, `${JSON.stringify(task)}\n`);
  await writeFile(proposalPath, `${JSON.stringify(proposal)}\n`);
  db.prepare("UPDATE classification_proposals SET task_digest = ?").run(forgedDigest);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("task_provenance_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("proposal batch, digest, and task membership are validated from current artifacts", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db);
  await writeFile(join(project, "work/classification_proposals.jsonl"), `${JSON.stringify({
    batch_id: "wrong_batch",
    task_digest: "b".repeat(64),
    model_context: seeded.modelContext,
    proposals: [seeded.proposal],
  })}\n`);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("proposal_artifact_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("proposal model context is strictly shaped even when persisted content matches", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db);
  const malformedContext = { prompt_version: "classification-v1" };
  await writeFile(join(project, "work/classification_proposals.jsonl"), `${JSON.stringify({
    batch_id: seeded.batchId,
    task_digest: seeded.taskDigest,
    model_context: malformedContext,
    proposals: [seeded.proposal],
  })}\n`);
  db.prepare("UPDATE classification_proposals SET model_context = ?").run(JSON.stringify(malformedContext));

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("proposal_artifact_malformed"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("review-routed proposal without its persisted review outcome blocks", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db, { status: "review-routed" });
  db.prepare("DELETE FROM review_items WHERE object_id = ?").run(seeded.txId);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("proposal_review_missing"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("accepted proposal must exactly equal the applied final classification", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db);
  db.prepare(`UPDATE expense_classifications SET prelim_category = 'Supplies',
    schedule_c_line_staging = 'Schedule C - Supplies', business_use_pct = 50,
    deductible_staging_amount = 0.05, personal_amount = 0.05,
    grounding_id = 'irs_2025_pub_334' WHERE tx_id = ?`).run(seeded.txId);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("accepted_proposal_classification_mismatch"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("review-routed proposal must remain non-Accepted even with a review item", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const seeded = await seedProposalArtifacts(project, db, { status: "review-routed" });
  db.prepare("UPDATE expense_classifications SET review_status = 'Accepted' WHERE tx_id = ?").run(seeded.txId);

  const result = await validatePackage(db, { project });

  assert.ok(blockerCodes(result).has("review_routed_classification_accepted"));
  assert.equal(result.checks.find((item) => item.check_id === "proposals.committed").status, "failed");
});

test("Accepted classifications use a closed taxonomy and reject CPA-classify fallback", async (t) => {
  for (const category of ["Unknown category", "Other / CPA classify"]) {
    await t.test(category, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      db.prepare(`UPDATE expense_classifications SET prelim_category = ?,
        schedule_c_line_staging = 'CPA classify'`).run(category);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has("accepted_category_invalid"));
      assert.equal(result.checks.find((item) => item.check_id === "category_tax_line.tieout").status, "failed");
    });
  }
});

test("accepted grounding rejects missing, stale, and wrong-year records", async (t) => {
  for (const [name, mutate, code] of [
    ["missing", (db) => { db.exec("PRAGMA foreign_keys = OFF"); db.prepare("DELETE FROM grounding_rules").run(); }, "accepted_grounding_missing"],
    ["stale", (db) => db.prepare("UPDATE grounding_rules SET freshness_status = 'stale'").run(), "accepted_grounding_stale"],
    ["wrong-year", (db) => db.prepare("UPDATE grounding_rules SET tax_year = 2024 WHERE grounding_id = 'irs_2025_schedule_c_instructions'").run(), "accepted_grounding_wrong_year"],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      mutate(db);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has(code));
    });
  }
});

test("accepted grounding requires matching rule area and an IRS URL", async (t) => {
  for (const [name, sql] of [
    ["rule area", "UPDATE grounding_rules SET rule_area = 'recordkeeping' WHERE grounding_id = 'irs_2025_schedule_c_instructions'"],
    ["URL", "UPDATE grounding_rules SET source_url = 'https://example.com/not-irs' WHERE grounding_id = 'irs_2025_schedule_c_instructions'"],
  ]) {
    await t.test(name, async (t) => {
      const { project, db } = await projectFixture(t);
      t.after(() => db.close());
      db.exec(sql);
      const result = await validatePackage(db, { project });
      assert.ok(blockerCodes(result).has("accepted_grounding_mismatch"));
      assert.equal(result.checks.find((item) => item.check_id === "grounding.accepted").status, "failed");
    });
  }
});

test("open reviews are warnings except when they invalidate an Accepted claim", async (t) => {
  const generic = await projectFixture(t);
  t.after(() => generic.db.close());
  generic.db.prepare(`INSERT INTO review_items
    (review_id, object_type, object_id, severity, owner, question, reason, grounding_id, status)
    VALUES ('review_generic', 'package', 'package', 'warning', 'user', 'Check?', 'Open item', 'irs_recordkeeping_page', 'open')`).run();
  const warningResult = await validatePackage(generic.db, { project: generic.project });
  assert.equal(warningResult.status, "passed");
  assert.ok(warningResult.warnings.some((item) => item.code === "open_review"));

  const accepted = await projectFixture(t);
  t.after(() => accepted.db.close());
  const txId = accepted.db.prepare("SELECT tx_id FROM ledger_transactions LIMIT 1").get().tx_id;
  accepted.db.prepare(`INSERT INTO review_items
    (review_id, object_type, object_id, severity, owner, question, reason, grounding_id, status)
    VALUES ('review_accepted', 'transaction', ?, 'warning', 'user', 'Check?', 'Accepted remains disputed', 'irs_recordkeeping_page', 'open')`).run(txId);
  const failed = await validatePackage(accepted.db, { project: accepted.project });
  assert.ok(blockerCodes(failed).has("accepted_with_open_review"));
});

test("decimal source text is converted to integer cents and excess precision fails closed", async (t) => {
  const exact = await projectFixture(t);
  t.after(() => exact.db.close());
  const result = await validatePackage(exact.db, { project: exact.project });
  assert.equal(result.checks.find((check) => check.check_id === "ledger.global").expected.amount_cents, "-30");

  const project = await mkdtemp(join(tmpdir(), "package-validation-precision-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const path of ["profile", "work", "sources/bank"]) await mkdir(join(project, path), { recursive: true });
  await writeFile(join(project, "profile", "business-profile.json"), '{"taxYear":2025}\n');
  const bytes = csv([["2025-01-10", "0.001", "Vendor", "Checking", "Advertising", "100", "outflow"]]);
  await writeFile(join(project, "sources/bank/activity.csv"), bytes);
  await writeFile(join(project, "work/source_inventory.json"), JSON.stringify({ sources: [{ path: "sources/bank/activity.csv", hash: digest(bytes), size: bytes.length, ext: ".csv", numericEligible: true }] }));
  const db = createBookkeepingStore(join(project, "work/bookkeeping.sqlite"));
  t.after(() => db.close());
  const failed = await validatePackage(db, { project });
  assert.ok(blockerCodes(failed).has("unsupported_source_precision"));
});

test("cent aggregation remains exact beyond Number.MAX_SAFE_INTEGER", async () => {
  const module = await import("../../skills/agentic-bookkeeping/scripts/lib/package-validation.mjs");
  assert.equal(typeof module.sumCentValues, "function");
  assert.equal(typeof module.subtractCentValues, "function");
  const values = Array.from({ length: 100_000 }, () => "100000000000");
  const total = module.sumCentValues(values);
  assert.equal(total, "10000000000000000");
  assert.equal(module.subtractCentValues(total, "9999999999999999"), "1");
});

test("malformed inventory, report symlinks, and missing DB fail safely", async (t) => {
  const malformed = await projectFixture(t);
  t.after(() => malformed.db.close());
  await writeFile(join(malformed.project, "work/source_inventory.json"), "{nope\n");
  const result = await validatePackage(malformed.db, { project: malformed.project });
  assert.ok(blockerCodes(result).has("inventory_malformed"));
  assert.equal((await reports(malformed.project)).json.status, "failed");

  const linked = await projectFixture(t);
  t.after(() => linked.db.close());
  const outside = join(linked.project, "outside.json");
  await writeFile(outside, "sentinel\n");
  await symlink(outside, join(linked.project, "work/validation_report.json"));
  await assert.rejects(validatePackage(linked.db, { project: linked.project }), /symbolic link/i);
  assert.equal(await readFile(outside, "utf8"), "sentinel\n");
  await assert.rejects(lstat(join(linked.project, "work/validation_report.md")), { code: "ENOENT" });

  const missing = await mkdtemp(join(tmpdir(), "package-validation-missing-db-"));
  t.after(() => rm(missing, { recursive: true, force: true }));
  await mkdir(join(missing, "work"), { recursive: true });
  await mkdir(join(missing, "profile"), { recursive: true });
  await writeFile(join(missing, "profile/business-profile.json"), '{"taxYear":2025}\n');
  const cli = spawnSync(process.execPath, [CLI, "--project", missing, "--tax-year", "2025"], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.equal(JSON.parse(cli.stdout).status, "failed");
  assert.ok(blockerCodes(JSON.parse(cli.stdout)).has("database_missing"));
  assert.equal((await committedReports(missing)).json.status, "failed");
});

test("safe existing projects get lifecycle reports before database open", async (t) => {
  for (const [name, setup, args, code] of [
    ["missing work and DB", async (project) => {
      await mkdir(join(project, "profile"));
      await writeFile(join(project, "profile/business-profile.json"), '{"taxYear":2025}\n');
    }, ["--tax-year", "2025"], "database_missing"],
    ["missing profile", async (project) => mkdir(join(project, "work")), [], "profile_invalid"],
    ["malformed profile", async (project) => {
      await mkdir(join(project, "work"));
      await mkdir(join(project, "profile"));
      await writeFile(join(project, "profile/business-profile.json"), "{bad\n");
    }, [], "profile_invalid"],
    ["mismatched year", async (project) => {
      await mkdir(join(project, "work"));
      await mkdir(join(project, "profile"));
      await writeFile(join(project, "profile/business-profile.json"), '{"taxYear":2025}\n');
    }, ["--tax-year", "2024"], "tax_year_invalid"],
  ]) {
    await t.test(name, async (t) => {
      const project = await mkdtemp(join(tmpdir(), "validation-lifecycle-"));
      t.after(() => rm(project, { recursive: true, force: true }));
      await setup(project);
      const run = spawnSync(process.execPath, [CLI, "--project", project, ...args], { encoding: "utf8" });
      assert.notEqual(run.status, 0);
      const result = JSON.parse(run.stdout);
      assert.equal(result.status, "failed");
      assert.ok(blockerCodes(result).has(code));
      const committed = await committedReports(project);
      assert.equal(committed.json.run_id, result.run_id);
      assert.equal(committed.manifest.status, "failed");
    });
  }
});

test("missing inventory after read-only database open still publishes failed reports", async (t) => {
  const { project, database, db } = await projectFixture(t);
  db.close();
  await rm(join(project, "work/source_inventory.json"));
  const run = spawnSync(process.execPath, [CLI, "--project", project], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  const result = JSON.parse(run.stdout);
  assert.ok(blockerCodes(result).has("inventory_malformed"));
  assert.equal((await committedReports(project)).json.status, "failed");
  assert.ok((await stat(database)).isFile());
});

test("a missing project typo is not created and returns structured no-report stderr", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "validation-project-typo-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const project = join(parent, "does-not-exist");
  const run = spawnSync(process.execPath, [CLI, "--project", project, "--tax-year", "2025"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.equal(run.stdout, "");
  const failure = JSON.parse(run.stderr);
  assert.equal(failure.status, "failed");
  assert.equal(failure.report_location, null);
  assert.match(failure.message, /project.*exist/i);
  await assert.rejects(lstat(project), { code: "ENOENT" });
});

test("CLI opens SQLite read-only and preserves schema, version, contents, hash, and mtime", async (t) => {
  const { project, database, db } = await projectFixture(t);
  db.exec("PRAGMA user_version = 7");
  db.close();
  const before = databaseSnapshot(database);
  const beforeBytes = await readFile(database);
  const beforeStat = await stat(database);

  const run = spawnSync(process.execPath, [CLI, "--project", project], { encoding: "utf8" });

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(databaseSnapshot(database), before);
  assert.equal(digest(await readFile(database)), digest(beforeBytes));
  assert.equal((await stat(database)).mtimeMs, beforeStat.mtimeMs);
});

test("CLI validates a private WAL snapshot without creating or changing source sidecars", async (t) => {
  const { project, database, db } = await projectFixture(t);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.prepare("UPDATE source_documents SET extraction_status = 'verified'").run();
  await rm(`${database}-shm`, { force: true });
  const before = await databaseFileSet(database);
  assert.equal(before["-wal"].exists, true);
  assert.equal(before["-shm"].exists, false);

  const run = spawnSync(process.execPath, [CLI, "--project", project], { encoding: "utf8" });

  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.deepEqual(await databaseFileSet(database), before);
});

test("CLI snapshots an existing WAL and SHM pair without changing either source file", async (t) => {
  const { project, database, db } = await projectFixture(t);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.prepare("UPDATE source_documents SET extraction_status = 'verified'").run();
  const before = await databaseFileSet(database);
  assert.equal(before["-wal"].exists, true);
  assert.equal(before["-shm"].exists, true);

  const run = spawnSync(process.execPath, [CLI, "--project", project], { encoding: "utf8" });

  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.deepEqual(await databaseFileSet(database), before);
});

test("unstable SQLite snapshot fails with reports without opening the source", async (t) => {
  const { project, database, db } = await projectFixture(t);
  db.close();
  const before = await databaseFileSet(database);
  const run = spawnSync(process.execPath, [CLI, "--project", project], {
    encoding: "utf8",
    env: { ...process.env, BOOKKEEPING_VALIDATION_SNAPSHOT_FAULT: "unstable" },
  });
  assert.notEqual(run.status, 0);
  const result = JSON.parse(run.stdout);
  assert.ok(blockerCodes(result).has("database_snapshot_unstable"));
  assert.deepEqual(await databaseFileSet(database), before);
  assert.equal((await committedReports(project)).json.status, "failed");
});

test("direct validation API performs no SQLite DDL or DML", async (t) => {
  const { project, database, db } = await projectFixture(t);
  db.exec("PRAGMA user_version = 9");
  const before = databaseSnapshot(database);
  const beforeBytes = await readFile(database);

  await validatePackage(db, { project });

  assert.deepEqual(databaseSnapshot(database), before);
  assert.equal(digest(await readFile(database)), digest(beforeBytes));
  db.close();
});

test("manifest commits immutable matching report pairs and Markdown has full JSON parity", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const result = await validatePackage(db, { project });
  const committed = await committedReports(project);
  const latest = await reports(project);
  const rendered = markdownJson(committed.markdown);

  assert.equal(committed.manifest.run_id, result.run_id);
  assert.equal(committed.manifest.status, result.status);
  assert.match(committed.manifest.json_path, new RegExp(`^validation_runs/${result.run_id}/validation_report\\.json$`));
  assert.equal(committed.json.run_id, latest.json.run_id);
  assert.equal(markdownJson(latest.markdown).run_id, result.run_id);
  assert.equal(rendered.run_id, result.run_id);
  assert.equal(rendered.status, result.status);
  assert.equal(rendered.blockers.length, result.blockers.length);
  assert.equal(rendered.warnings.length, result.warnings.length);
  assert.deepEqual(rendered.checks, result.checks);
  for (const item of rendered.checks) {
    assert.deepEqual(Object.keys(item), ["check_id", "status", "severity", "expected", "actual", "variance", "evidence_refs", "message"]);
  }
  const sourceCheck = result.checks.find((item) => item.check_id === "source.sqlite");
  assert.ok(sourceCheck.expected.raw_sources.every((source) => source.hash && Number.isInteger(source.row_count)));
  assert.ok(sourceCheck.actual.source_documents.every((source) => source.hash && Number.isInteger(source.row_count)));
});

test("interrupted pair publication never advances the authoritative manifest", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  await validatePackage(db, { project });
  const before = await committedReports(project);
  db.prepare("DELETE FROM expense_classifications").run();

  for (const reportFault of ["after_versioned_json", "after_latest_json"]) {
    await assert.rejects(
      validatePackage(db, { project, reportFault }),
      /injected report publication interruption/i
    );
    const after = await committedReports(project);
    assert.deepEqual(after.manifest, before.manifest);
    assert.equal(after.json.run_id, before.json.run_id);
    assert.equal(after.manifest.status, "passed");
  }
});

test("CLI emits JSON and uses status 0 only for a passing report", async (t) => {
  const valid = await projectFixture(t);
  valid.db.close();
  const passed = spawnSync(process.execPath, [CLI, "--project", valid.project], { encoding: "utf8" });
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(JSON.parse(passed.stdout).status, "passed");

  const invalid = await projectFixture(t);
  invalid.db.prepare("DELETE FROM expense_classifications").run();
  invalid.db.close();
  const failed = spawnSync(process.execPath, [CLI, "--project", invalid.project], { encoding: "utf8" });
  assert.notEqual(failed.status, 0);
  assert.equal(JSON.parse(failed.stdout).status, "failed");
  assert.equal(JSON.parse(await readFile(join(invalid.project, "work/validation_report.json"), "utf8")).status, "failed");
});

test("source reader enforces the structured row resource limit", async (t) => {
  const row = ["2025-01-10", "1.00", "Vendor", "Checking", "Advertising", "100", "outflow"];
  const rows = Array.from({ length: 100_001 }, () => row);
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const bytes = csv(rows);
  await writeFile(join(project, "sources/bank/activity.csv"), bytes);
  await writeFile(join(project, "work/source_inventory.json"), JSON.stringify({ sources: [{ path: "sources/bank/activity.csv", hash: digest(bytes), size: bytes.length, ext: ".csv", numericEligible: true }] }));
  const result = await validatePackage(db, { project });
  assert.ok(blockerCodes(result).has("source_resource_limit"));
});

test("global ledger aggregation has an independent failure path", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  const intercepted = interceptQuery(db, /validation_global_detail_path/, (rows) => rows.map((row, index) => index ? row : { ...row, amount: row.amount + 1 }));
  const result = await validatePackage(intercepted, { project });
  assert.deepEqual(result.blockers.map((item) => item.code), ["global_ledger_mismatch"]);
  assert.equal(result.checks.find((item) => item.check_id === "ledger.global").status, "failed");
});

test("every blocker identifies a failed check", async (t) => {
  const { project, db } = await projectFixture(t);
  t.after(() => db.close());
  db.prepare("DELETE FROM expense_classifications").run();
  const result = await validatePackage(db, { project });
  const checks = new Map(result.checks.map((item) => [item.check_id, item]));
  assert.ok(result.blockers.length > 0);
  for (const blocker of result.blockers) {
    assert.equal(typeof blocker.check_id, "string", blocker.code);
    assert.equal(checks.get(blocker.check_id)?.status, "failed", blocker.code);
  }
});

test("income classification with a wrong Schedule C line is a hard blocker", async (t) => {
  // Bank source with one outflow and one inflow; the inflow gets a tampered income classification.
  const { project, db } = await projectFixture(t, {
    rows: [
      ["2025-01-10", "0.10", "Vendor A", "Checking", "Advertising", "100", "outflow"],
      ["2025-02-15", "500.00", "Client X", "Checking", "Advertising", "0", "inflow"],
    ],
  });
  t.after(() => db.close());

  // Baseline: the project (inflow included) must pass before the bad income row is added.
  const baseline = await validatePackage(db, { project, taxYear: 2025 });
  assert.equal(baseline.status, "passed", JSON.stringify(baseline.blockers));

  const inflow = db.prepare("SELECT tx_id FROM ledger_transactions WHERE direction = 'inflow' LIMIT 1").get();
  assert.ok(inflow, "fixture must contain an inflow transaction");
  insertIncomeClassification(db, {
    txId: inflow.tx_id,
    incomeCategory: "Business income",
    scheduleCLineStaging: "Exclude - account transfer", // WRONG line for Business income
    includedInIncome: 1,
    groundingId: "irs_2025_schedule_c_instructions",
    confidence: 0.8,
    reviewStatus: "Needs review",
  });

  const result = await validatePackage(db, { project, taxYear: 2025 });

  assert.ok(blockerCodes(result).has("income_tax_line_mismatch"), JSON.stringify(result.blockers));
  assert.notEqual(result.status, "passed");
  assert.equal(result.checks.find((item) => item.check_id === "income_classification.integrity").status, "failed");
});

test("income classification netting against a non-refund category is a hard blocker", async (t) => {
  // Internally-consistent Business income row, but it nets against an expense category.
  // Only refunds may net; this must fail closed.
  const { project, db } = await projectFixture(t, {
    rows: [
      ["2025-01-10", "0.10", "Vendor A", "Checking", "Advertising", "100", "outflow"],
      ["2025-02-15", "500.00", "Client X", "Checking", "Advertising", "0", "inflow"],
    ],
  });
  t.after(() => db.close());

  const baseline = await validatePackage(db, { project, taxYear: 2025 });
  assert.equal(baseline.status, "passed", JSON.stringify(baseline.blockers));

  const inflow = db.prepare("SELECT tx_id FROM ledger_transactions WHERE direction = 'inflow' LIMIT 1").get();
  assert.ok(inflow, "fixture must contain an inflow transaction");
  insertIncomeClassification(db, {
    txId: inflow.tx_id,
    incomeCategory: "Business income",
    scheduleCLineStaging: "Schedule C - Gross receipts (Line 1)",
    includedInIncome: 1,
    groundingId: "irs_2025_schedule_c_instructions",
    confidence: 0.8,
    reviewStatus: "Needs review",
    netsAgainstCategory: "Office/software", // illegal: only refunds may net
  });

  const result = await validatePackage(db, { project, taxYear: 2025 });

  assert.ok(blockerCodes(result).has("income_nets_against_non_refund"), JSON.stringify(result.blockers));
  assert.notEqual(result.status, "passed");
  assert.equal(result.checks.find((item) => item.check_id === "income_classification.integrity").status, "failed");
});

test("income classification with an invalid refund target is a hard blocker", async (t) => {
  // Consistent refund row, but it nets against a non-deductible target category.
  const { project, db } = await projectFixture(t, {
    rows: [
      ["2025-01-10", "0.10", "Vendor A", "Checking", "Advertising", "100", "outflow"],
      ["2025-02-15", "500.00", "Client X", "Checking", "Advertising", "0", "inflow"],
    ],
  });
  t.after(() => db.close());

  const baseline = await validatePackage(db, { project, taxYear: 2025 });
  assert.equal(baseline.status, "passed", JSON.stringify(baseline.blockers));

  const inflow = db.prepare("SELECT tx_id FROM ledger_transactions WHERE direction = 'inflow' LIMIT 1").get();
  assert.ok(inflow, "fixture must contain an inflow transaction");
  insertIncomeClassification(db, {
    txId: inflow.tx_id,
    incomeCategory: "Refund / reimbursement",
    scheduleCLineStaging: "Pending netting (SP3)",
    includedInIncome: 0,
    groundingId: "irs_recordkeeping_page",
    confidence: 0.8,
    reviewStatus: "Needs review",
    netsAgainstCategory: "Personal/non-deductible", // invalid refund target
  });

  const result = await validatePackage(db, { project, taxYear: 2025 });

  assert.ok(blockerCodes(result).has("income_refund_target_invalid"), JSON.stringify(result.blockers));
  assert.notEqual(result.status, "passed");
  assert.equal(result.checks.find((item) => item.check_id === "income_classification.integrity").status, "failed");
});
