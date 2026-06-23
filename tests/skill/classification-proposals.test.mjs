import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  createBookkeepingStore,
  insertExpenseClassification,
  insertAuditEvent,
  insertLedgerTransaction,
  insertReviewItem,
  insertSourceDocument,
  insertGroundingRules,
} from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";
import { GROUNDING_RULES } from "../../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";
import {
  CLASSIFICATION_CATEGORIES,
  classificationTaskDigest,
  generateClassificationTasks,
} from "../../skills/agentic-bookkeeping/scripts/lib/classification-tasks.mjs";
import { importClassificationProposals } from "../../skills/agentic-bookkeeping/scripts/lib/proposal-importer.mjs";

const TAXONOMY = [
  "Advertising", "Commissions and fees", "Contract labor", "Insurance",
  "Legal and professional services", "Office/software", "Supplies", "Travel",
  "Meals", "Car and truck", "Phone and internet", "Dues and licenses",
  "Assets/equipment review", "Home office worksheet", "Personal/non-deductible",
  "Other / CPA classify",
  "Car & truck", "Commissions paid", "Legal & professional", "Office expense",
  "Owner draw (non-deductible)", "Personal", "Personal (non-deductible)",
  "Commissions & fees", "Other", "Rent-other", "Telephone",
];

async function projectFixture(t, profile = {}) {
  const project = await mkdtemp(join(tmpdir(), "classification-proposals-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(project, { recursive: true, force: true });
  });
  await mkdir(join(project, "work"));
  await mkdir(join(project, "profile"));
  await writeFile(join(project, "profile", "business-profile.json"), `${JSON.stringify({
    taxYear: 2025,
    industryProfile: "real_estate",
    ...profile,
  })}\n`);
  return project;
}

function seedSource(db, { sourceId = "src_2025_card", hash = "source-hash-2025", taxYear = 2025 } = {}) {
  insertGroundingRules(db, GROUNDING_RULES);
  insertSourceDocument(db, {
    sourceId, fileName: "card.csv", docType: "cards_csv", institution: "cards",
    platform: "sources/cards/card.csv", accountLast4: "", taxYear,
    periodStart: `${taxYear}-01-01`, periodEnd: `${taxYear}-12-31`, hash,
    extractionStatus: "loaded", rowCount: 3,
  });
}

function seedTransaction(db, {
  txId, date, payee, normalizedPayee = payee.toUpperCase(), amount = 100,
  account = "Amex", memo = "", direction = "outflow", sourceId = "src_2025_card",
}) {
  insertLedgerTransaction(db, {
    txId, sourceId, sourceLocation: `sources/cards/card.csv#row=${txId}`,
    transactionDate: date, postDate: date, amount, direction, payee, memo, account,
    normalizedPayee, duplicateGroupId: "", extractionConfidence: 1,
  });
}

function proposal(batchId, txId, overrides = {}) {
  return {
    batch_id: batchId,
    model_context: { prompt_version: "classification-v1", taxonomy_version: "schedule-c-v1" },
    proposals: [{
      tx_id: txId,
      proposed_category: "Advertising",
      proposed_business_use_pct: 100,
      confidence: 0.95,
      grounding_id: "irs_2025_schedule_c_instructions",
      reason: "Paid advertising for business lead generation.",
      needs_user_question: false,
      question: "",
      ...overrides,
    }],
  };
}

async function writeProposals(project, lines) {
  let tasks = [];
  try {
    tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8"))
      .trim().split("\n").filter(Boolean).map(JSON.parse);
  } catch {}
  const digests = new Map(tasks.map((task) => [task.batch_id, task.task_digest]));
  const completed = lines.map((line) => {
    if (typeof line === "string" || Object.hasOwn(line, "task_digest")) return line;
    return { ...line, task_digest: digests.get(line.batch_id) };
  });
  await writeFile(
    join(project, "work", "classification_proposals.jsonl"),
    `${completed.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n")}\n`
  );
}

test("task digest binds proposals to current source hashes and transaction facts", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_digest", date: "2025-01-10", payee: "Ads", memo: "campaign" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  assert.match(task.task_digest, /^[a-f0-9]{64}$/);
  await writeProposals(project, [proposal(task.batch_id, "tx_digest")]);

  db.prepare("UPDATE source_documents SET hash = 'changed-source-hash' WHERE source_id = 'src_2025_card'").run();

  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /task.digest|current SQLite|source hash/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("canonical task digest changes for every classification context dimension", () => {
  const transactions = [{
    tx_id: "tx_context", transaction_date: "2025-01-11", payee: "Ads",
    amount: 50, account: "Card", memo: "campaign", direction: "outflow",
    source_hash: "hash",
  }];
  const base = {
    industryProfile: "real_estate",
    taxonomyVersion: "schedule-c-v1",
    allowedCategories: CLASSIFICATION_CATEGORIES,
    groundingOptions: [{
      grounding_id: "irs_2025_schedule_c_instructions", tax_year: 2025,
      freshness_status: "checked", doc_version_date: "2025",
    }],
    control: { auto_accept_threshold: 250, confidence_threshold: 0.9 },
  };
  const contexts = [
    base,
    { ...base, industryProfile: "insurance" },
    { ...base, taxonomyVersion: "schedule-c-v2" },
    { ...base, allowedCategories: [...CLASSIFICATION_CATEGORIES, "Future category"] },
    { ...base, groundingOptions: [{ ...base.groundingOptions[0], freshness_status: "current" }] },
    { ...base, control: { ...base.control, auto_accept_threshold: 200 } },
  ];
  const groupKey = ["ADS", "CARD", "2025-01"].join("\0");
  const digests = contexts.map((context) => classificationTaskDigest(2025, groupKey, transactions, context));
  assert.equal(new Set(digests).size, contexts.length);
});

test("regenerated profile, control, and grounding context invalidates an old proposal", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_context_regen", date: "2025-01-12", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const taskPath = join(project, "work", "classification_tasks.jsonl");
  const initial = JSON.parse((await readFile(taskPath, "utf8")).trim());
  await writeProposals(project, [proposal(initial.batch_id, "tx_context_regen")]);

  const profilePath = join(project, "profile", "business-profile.json");
  await writeFile(profilePath, `${JSON.stringify({ taxYear: 2025, industryProfile: "insurance" })}\n`);
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const profileDigest = JSON.parse((await readFile(taskPath, "utf8")).trim()).task_digest;

  await writeFile(profilePath, `${JSON.stringify({ taxYear: 2025, industryProfile: "insurance", autoAcceptThreshold: 200 })}\n`);
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const controlDigest = JSON.parse((await readFile(taskPath, "utf8")).trim()).task_digest;

  db.prepare(`UPDATE grounding_rules SET freshness_status = 'current', doc_version_date = '2025-rev2'
    WHERE grounding_id = 'irs_2025_schedule_c_instructions'`).run();
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const groundingDigest = JSON.parse((await readFile(taskPath, "utf8")).trim()).task_digest;

  assert.equal(new Set([initial.task_digest, profileDigest, controlDigest, groundingDigest]).size, 4);
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /task_digest.*generated task/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("batch IDs include a digest of the complete Unicode grouping key and remain self-importable", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  for (const [index, merchant] of ["ACME-A", "ACME A", "東京", "北京"].entries()) {
    seedTransaction(db, {
      txId: `tx_group_${index}`, date: "2025-02-10", payee: merchant,
      normalizedPayee: merchant, account: "Card",
    });
  }
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(new Set(tasks.map((task) => task.batch_id)).size, 4);
  await writeProposals(project, tasks.map((task) => proposal(task.batch_id, task.transactions[0].tx_id)));
  const summary = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(summary.proposalCount, 4);
});

test("strict JSONL rejects duplicate keys inside nested objects", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_dup_key", date: "2025-02-11", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  const raw = JSON.stringify(proposal(task.batch_id, "tx_dup_key"));
  const withDigest = raw.replace('"model_context":{', `"task_digest":"${task.task_digest}","model_context":{`);
  const duplicated = withDigest.replace('"prompt_version":"classification-v1"', '"prompt_version":"classification-v1","prompt_version":"classification-v2"');
  await writeFile(join(project, "work", "classification_proposals.jsonl"), `${duplicated}\n`);
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /duplicate JSON object key.*prompt_version/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("strict JSONL rejects duplicate keys in generated task objects", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_task_dup_key", date: "2025-02-12", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const taskPath = join(project, "work", "classification_tasks.jsonl");
  const raw = (await readFile(taskPath, "utf8")).trim();
  await writeFile(taskPath, `${raw.replace('"tax_year":2025', '"tax_year":2025,"tax_year":2024')}\n`);
  const task = JSON.parse(raw);
  await writeProposals(project, [proposal(task.batch_id, "tx_task_dup_key")]);
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /duplicate JSON object key.*tax_year/i);
});

test("generates stable classification batches by normalized merchant, account, and month", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_b", date: "2025-03-20", payee: "Google Ads #2", normalizedPayee: "GOOGLE ADS", amount: 90 });
  seedTransaction(db, { txId: "tx_a", date: "2025-03-02", payee: "Google Ads", normalizedPayee: "GOOGLE ADS", amount: 80 });
  seedTransaction(db, { txId: "tx_in", date: "2025-03-03", payee: "Client", amount: 500, direction: "inflow" });

  const first = await generateClassificationTasks(db, { project, taxYear: 2025 });
  const firstBytes = await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8");
  const second = await generateClassificationTasks(db, { project, taxYear: 2025 });
  const secondBytes = await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8");

  assert.deepEqual(first, second);
  assert.equal(firstBytes, secondBytes);
  const tasks = firstBytes.trim().split("\n").map(JSON.parse);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].transactions.map(({ tx_id }) => tx_id), ["tx_a", "tx_b"]);
  assert.equal(tasks[0].industry_profile, "real_estate");
  assert.deepEqual(tasks[0].allowed_categories, TAXONOMY);
  assert.deepEqual(tasks[0].control, { auto_accept_threshold: 250, confidence_threshold: 0.9 });
  assert.ok(tasks[0].grounding_options.every((id) => !id.includes("2024")));
});

test("task grounding options contain only structurally valid persisted rules", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  db.prepare("DELETE FROM grounding_rules WHERE grounding_id = 'irs_recordkeeping_page'").run();
  db.prepare("UPDATE grounding_rules SET source_url = 'https://example.com/not-irs' WHERE grounding_id = 'irs_2025_pub_334'").run();
  seedTransaction(db, { txId: "tx_grounding_options", date: "2025-03-21", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  assert.ok(!task.grounding_options.includes("irs_recordkeeping_page"));
  assert.ok(!task.grounding_options.includes("irs_2025_pub_334"));
  assert.ok(task.grounding_options.includes("irs_2025_schedule_c_instructions"));
});

test("accepts only a fully qualified low-risk small outflow and audits its source hash", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_ads", date: "2025-04-03", payee: "Google Ads", amount: 125 });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_ads")]);

  const summary = await importClassificationProposals(db, { project, taxYear: 2025 });

  assert.deepEqual(summary, { status: "passed", taxYear: 2025, batchCount: 1, proposalCount: 1, acceptedCount: 1, reviewCount: 0 });
  const classification = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_ads");
  assert.equal(classification.review_status, "Accepted");
  assert.equal(classification.prelim_category, "Advertising");
  const stored = db.prepare("SELECT * FROM classification_proposals WHERE tx_id = ?").get("tx_ads");
  assert.equal(stored.status, "accepted");
  const audit = db.prepare("SELECT * FROM audit_events WHERE output_refs LIKE '%tx_ads%'").get();
  assert.match(audit.output_refs, /proposal_/);
  assert.equal(audit.source_hashes, "source-hash-2025");
  assert.equal(JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8")).status, "passed");
});

test("accepts a mapped low-risk taxonomy category with its matching rule area", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_insurance", date: "2025-04-04", payee: "Business Insurance", amount: 100 });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_insurance", {
    proposed_category: "Insurance",
    grounding_id: "irs_2025_pub_334",
  })]);
  const summary = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(summary.acceptedCount, 1);
  assert.match(
    db.prepare("SELECT schedule_c_line_staging FROM expense_classifications WHERE tx_id = ?").get("tx_insurance").schedule_c_line_staging,
    /Insurance/
  );
});

test("routes conservative-gate failures to review with nonempty reasons", async (t) => {
  const cases = [
    ["Meals", { proposed_category: "Meals", grounding_id: "irs_2025_pub_463" }],
    ["mixed use", { proposed_business_use_pct: 60 }],
    ["large amount", {}, 300],
    ["low confidence", { confidence: 0.89 }],
    ["question needed", { needs_user_question: true, question: "Was this solely for business?" }],
  ];
  for (const [name, overrides, amount = 100] of cases) {
    await t.test(name, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: `tx_${name.replaceAll(" ", "_")}`, date: "2025-05-01", payee: name, amount });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      await writeProposals(project, [proposal(task.batch_id, task.transactions[0].tx_id, overrides)]);
      const summary = await importClassificationProposals(db, { project, taxYear: 2025 });
      assert.equal(summary.reviewCount, 1);
      const review = db.prepare("SELECT * FROM review_items WHERE object_id = ?").get(task.transactions[0].tx_id);
      assert.ok(review.reason.trim());
      assert.notEqual(db.prepare("SELECT review_status FROM expense_classifications WHERE tx_id = ?").get(task.transactions[0].tx_id)?.review_status, "Accepted");
    });
  }
});

test("ATM cash, personal, payment-app gift, and transfer semantics never autoaccept", async (t) => {
  const cases = [
    ["atm", "ATM CASH WITHDRAWAL", "cash for business"],
    ["personal", "Personal Care Spa", "client gift"],
    ["payment-app", "Venmo", "gift transfer to friend"],
    ["transfer", "Bank Transfer", "transfer between accounts"],
  ];
  for (const [name, payee, memo] of cases) {
    await t.test(name, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: `tx_semantic_${name}`, date: "2025-05-02", payee, memo, amount: 50 });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      await writeProposals(project, [proposal(task.batch_id, `tx_semantic_${name}`)]);
      const result = await importClassificationProposals(db, { project, taxYear: 2025 });
      assert.equal(result.reviewCount, 1);
      assert.match(db.prepare("SELECT reason FROM review_items WHERE object_id = ? ORDER BY review_id DESC").get(`tx_semantic_${name}`).reason, /personal|cash|ATM|withdrawal|transfer|payment|gift/i);
    });
  }
});

test("source quality and tax-year hard blockers prevent autoaccept", async (t) => {
  for (const kind of ["duplicate", "confidence", "source-status", "validation", "reconciliation"]) {
    await t.test(kind, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: `tx_block_${kind}`, date: "2025-05-03", payee: "Ads", amount: 50 });
      if (kind === "duplicate") db.prepare("UPDATE ledger_transactions SET duplicate_group_id = 'dup_1' WHERE tx_id = ?").run(`tx_block_${kind}`);
      if (kind === "confidence") db.prepare("UPDATE ledger_transactions SET extraction_confidence = 0.99 WHERE tx_id = ?").run(`tx_block_${kind}`);
      if (kind === "source-status") db.prepare("UPDATE source_documents SET extraction_status = 'needs-review' WHERE source_id = 'src_2025_card'").run();
      if (kind === "validation" || kind === "reconciliation") {
        db.prepare(`INSERT INTO package_runs
          (package_run_id, tax_year, status, source_hashes, grounding_versions, validation_summary, workbook_path)
          VALUES ('run_block', 2025, 'Draft', '[]', '[]', '{}', '')`).run();
        if (kind === "validation") db.prepare(`INSERT INTO validation_results
          (validation_id, package_run_id, severity, code, message, object_type, object_id)
          VALUES ('validation_block', 'run_block', 'blocker', 'blocked', 'Hard blocker', 'transaction', ?)`)
          .run("src_2025_card");
        else db.prepare(`INSERT INTO variance_items
          (variance_id, package_run_id, check_name, source_a, source_b, amount, status, owner, resolution)
          VALUES ('variance_block', 'run_block', 'reconciliation', 'ledger', 'source', 10, 'unresolved', 'system', '')`).run();
      }
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      await writeProposals(project, [proposal(task.batch_id, `tx_block_${kind}`)]);
      const result = await importClassificationProposals(db, { project, taxYear: 2025 });
      assert.equal(result.reviewCount, 1);
    });
  }
});

test("persisted grounding is authoritative for missing, mismatched, and stale rules", async (t) => {
  for (const kind of ["missing", "mismatch", "stale"]) {
    await t.test(kind, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: `tx_grounding_${kind}`, date: "2025-05-04", payee: "Ads", amount: 50 });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      let task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      if (kind === "missing") db.prepare("DELETE FROM grounding_rules WHERE grounding_id = 'irs_2025_schedule_c_instructions'").run();
      if (kind === "mismatch") db.prepare("UPDATE grounding_rules SET rule_area = 'home-office' WHERE grounding_id = 'irs_2025_schedule_c_instructions'").run();
      if (kind === "stale") {
        db.prepare("UPDATE grounding_rules SET freshness_status = 'stale' WHERE grounding_id = 'irs_2025_schedule_c_instructions'").run();
        await generateClassificationTasks(db, { project, taxYear: 2025 });
        task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      }
      await writeProposals(project, [proposal(task.batch_id, `tx_grounding_${kind}`)]);
      if (kind === "stale") {
        const result = await importClassificationProposals(db, { project, taxYear: 2025 });
        assert.equal(result.reviewCount, 1);
        assert.equal(db.prepare("SELECT status FROM classification_proposals WHERE tx_id = ?").get(`tx_grounding_${kind}`).status, "review-routed");
      } else {
        await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /grounding/i);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
      }
    });
  }
});

test("human Needs review classification without system provenance is preserved byte-for-byte", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_human_review", date: "2025-05-05", payee: "Ads", amount: 50 });
  insertExpenseClassification(db, {
    txId: "tx_human_review", prelimCategory: "Human category", scheduleCLineStaging: "Human line",
    businessUsePct: 25, deductibleStagingAmount: 12.5, personalAmount: 37.5,
    ruleId: "human_rule", groundingId: "irs_recordkeeping_page", confidence: 0.8,
    reviewStatus: "Needs review", reviewReason: "Human-authored pending decision",
  });
  const before = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_human_review");
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_human_review")]);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.reviewCount, 1);
  assert.deepEqual(db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_human_review"), before);
  assert.equal(db.prepare("SELECT status FROM classification_proposals WHERE tx_id = ?").get("tx_human_review").status, "review-routed");
});

test("classification drift from its structured-import audit is preserved and review-routed", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_drifted_staging", date: "2025-05-06", payee: "Ads", amount: 50 });
  insertExpenseClassification(db, {
    txId: "tx_drifted_staging", prelimCategory: "Edited category", scheduleCLineStaging: "Schedule C - Advertising",
    businessUsePct: 100, deductibleStagingAmount: 50, personalAmount: 0,
    ruleId: "rule_edited_category", groundingId: "irs_2025_schedule_c_instructions", confidence: 0.95,
    reviewStatus: "Ready", reviewReason: "",
  });
  insertAuditEvent(db, {
    eventId: "audit_import_drifted", actor: "system", action: "import-structured-transaction",
    inputRefs: "src_2025_card:row", outputRefs: "tx_drifted_staging", confidence: 1,
    previousValue: "", newValue: "Advertising", reason: "Imported deterministic source facts.",
    sourceHashes: "source-hash-2025",
  });
  const before = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_drifted_staging");
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_drifted_staging")]);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.reviewCount, 1);
  assert.deepEqual(db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_drifted_staging"), before);
});

test("open review or unresolved evidence prevents auto-accept", async (t) => {
  for (const kind of ["review", "evidence"]) {
    await t.test(kind, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: `tx_${kind}`, date: "2025-06-01", payee: "Ads" });
      if (kind === "review") insertReviewItem(db, {
        reviewId: "review_existing", objectType: "transaction", objectId: `tx_${kind}`,
        severity: "warning", owner: "user", question: "Attach receipt", reason: "Missing receipt",
        groundingId: "irs_recordkeeping_page", status: "open",
      });
      if (kind === "evidence") db.prepare(`INSERT INTO evidence_links
        (evidence_id, tx_id, income_id, source_doc_id, evidence_type, match_method,
         match_confidence, required_fields_present, missing_fields, duplicate_risk)
        VALUES (?, ?, NULL, 'src_2025_card', 'receipt', 'unmatched', 0, '[]', '["receipt"]', 0)`)
        .run("evidence_missing", `tx_${kind}`);
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      await writeProposals(project, [proposal(task.batch_id, `tx_${kind}`)]);
      const result = await importClassificationProposals(db, { project, taxYear: 2025 });
      assert.equal(result.reviewCount, 1);
    });
  }
});

test("preflight rejects malformed, forbidden, mismatched, incomplete, and invalid proposals without DB mutation", async (t) => {
  const invalidCases = [
    ["malformed JSONL", ["{"]],
    ["forbidden nested source field", (batch) => [{ ...proposal(batch, "tx_one"), model_context: { prompt_version: "classification-v1", taxonomy_version: "schedule-c-v1", nested: { source_hash: "x" } } }]],
    ["invalid category", (batch) => [proposal(batch, "tx_one", { proposed_category: "Rent" })]],
    ["invalid percentage", (batch) => [proposal(batch, "tx_one", { proposed_business_use_pct: 101 })]],
    ["invalid confidence", (batch) => [proposal(batch, "tx_one", { confidence: Number.NaN })]],
    ["wrong grounding area", (batch) => [proposal(batch, "tx_one", { grounding_id: "irs_2025_pub_334" })]],
    ["wrong grounding year", (batch) => [proposal(batch, "tx_one", { grounding_id: "irs_2024_schedule_c_instructions" })]],
    ["unknown transaction", (batch) => [proposal(batch, "tx_unknown")]],
    ["unknown batch", () => [proposal("batch_unknown", "tx_one")]],
    ["missing proposal", (batch) => [{ ...proposal(batch, "tx_one"), proposals: [] }]],
    ["duplicate transaction", (batch) => [{ ...proposal(batch, "tx_one"), proposals: [proposal(batch, "tx_one").proposals[0], proposal(batch, "tx_one").proposals[0]] }]],
  ];
  for (const [name, makeLines] of invalidCases) {
    await t.test(name, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: "tx_one", date: "2025-07-01", payee: "Ads" });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      await writeProposals(project, typeof makeLines === "function" ? makeLines(task.batch_id) : makeLines);
      await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM review_items").get().n, 0);
      assert.equal(JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8")).status, "failed");
    });
  }
});

test("rejects inflow proposals and preserves accepted human classifications", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_out", date: "2025-08-01", payee: "Ads" });
  seedTransaction(db, { txId: "tx_in", date: "2025-08-02", payee: "Client", direction: "inflow" });
  insertExpenseClassification(db, {
    txId: "tx_out", prelimCategory: "Human category", scheduleCLineStaging: "Human line",
    businessUsePct: 50, deductibleStagingAmount: 50, personalAmount: 50,
    ruleId: "human", groundingId: "irs_recordkeeping_page", confidence: 1,
    reviewStatus: "Accepted", reviewReason: "Accepted by CPA",
  });
  const before = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = 'tx_out'").get();
  const generated = await generateClassificationTasks(db, { project, taxYear: 2025 });
  assert.equal(generated.transactionCount, 0);
  assert.deepEqual(db.prepare("SELECT * FROM expense_classifications WHERE tx_id = 'tx_out'").get(), before);
});

test("stale tasks cannot supersede a human classification accepted after generation", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_human_race", date: "2025-08-03", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  insertExpenseClassification(db, {
    txId: "tx_human_race", prelimCategory: "Human category", scheduleCLineStaging: "Human line",
    businessUsePct: 40, deductibleStagingAmount: 40, personalAmount: 60,
    ruleId: "human", groundingId: "irs_recordkeeping_page", confidence: 1,
    reviewStatus: "Accepted", reviewReason: "Accepted by user",
  });
  const before = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_human_race");
  await writeProposals(project, [proposal(task.batch_id, "tx_human_race")]);
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /already has an Accepted classification/i);
  assert.deepEqual(db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_human_race"), before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("import is idempotent and works inside a caller transaction", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_nested", date: "2025-09-01", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_nested")]);
  db.exec("BEGIN");
  await importClassificationProposals(db, { project, taxYear: 2025 });
  await importClassificationProposals(db, { project, taxYear: 2025 });
  db.exec("COMMIT");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events").get().n, 1);
});

test("outer transaction success is pending until caller commit and remains honest after rollback", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_outer_rollback", date: "2025-09-02", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_outer_rollback")]);
  db.exec("BEGIN");
  const summary = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(summary.status, "pending_outer_transaction");
  const artifact = JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8"));
  assert.equal(artifact.status, "pending_outer_transaction");
  assert.match(artifact.message, /caller.*commit/i);
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
  assert.equal(JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8")).status, "pending_outer_transaction");
});

test("standalone validation artifact write failure rolls back every importer mutation", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_unwritable_validation", date: "2025-09-04", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_unwritable_validation")]);
  const work = join(project, "work");
  await chmod(work, 0o500);
  try {
    await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /EACCES|permission denied|read-only/i);
  } finally {
    await chmod(work, 0o700);
  }
  for (const table of ["classification_proposals", "expense_classifications", "review_items", "audit_events"]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
  }
});

test("classification proposal table enforces status, confidence, percentage, and boolean checks", () => {
  const db = createBookkeepingStore(":memory:");
  try {
    seedSource(db);
    seedTransaction(db, { txId: "tx_checks", date: "2025-09-03", payee: "Ads" });
    const sql = `INSERT INTO classification_proposals
      (proposal_id, batch_id, task_digest, tx_id, proposed_category, proposed_business_use_pct,
       confidence, grounding_id, reason, needs_user_question, question, status, model_context)
      VALUES (?, 'batch', ?, 'tx_checks', 'Advertising', ?, ?,
        'irs_2025_schedule_c_instructions', 'reason', ?, '', ?, '{}')`;
    for (const [name, pct, confidence, booleanValue, status] of [
      ["status", 100, 0.9, 0, "bogus"],
      ["confidence", 100, 2, 0, "accepted"],
      ["percentage", 101, 0.9, 0, "accepted"],
      ["boolean", 100, 0.9, 2, "accepted"],
    ]) {
      assert.throws(() => db.prepare(sql).run(`proposal_${name}`, "a".repeat(64), pct, confidence, booleanValue, status), /constraint/i);
    }
  } finally {
    db.close();
  }
});

test("store rebuilds an empty legacy proposal table with the bound constrained schema", async (t) => {
  const project = await projectFixture(t);
  const database = join(project, "work", "legacy.sqlite");
  const legacy = new DatabaseSync(database);
  legacy.exec(`CREATE TABLE classification_proposals (
    proposal_id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL,
    tx_id TEXT NOT NULL UNIQUE,
    proposed_category TEXT NOT NULL,
    proposed_business_use_pct REAL NOT NULL,
    confidence REAL NOT NULL,
    grounding_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    needs_user_question INTEGER NOT NULL,
    question TEXT NOT NULL,
    status TEXT NOT NULL,
    model_context TEXT NOT NULL
  )`);
  legacy.close();
  const db = createBookkeepingStore(database);
  try {
    const columns = db.prepare("PRAGMA table_info(classification_proposals)").all().map((column) => column.name);
    assert.ok(columns.includes("task_digest"));
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'classification_proposals'").get().sql, /CHECK\s*\(status IN/i);
  } finally {
    db.close();
  }
});

test("task and validation outputs refuse symbolic-link destinations", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_link", date: "2025-10-01", payee: "Ads" });
  const outside = join(project, "outside.txt");
  await writeFile(outside, "unchanged");
  await symlink(outside, join(project, "work", "classification_tasks.jsonl"));
  await assert.rejects(generateClassificationTasks(db, { project, taxYear: 2025 }), /symbolic link/i);
  assert.equal(await readFile(outside, "utf8"), "unchanged");
});

test("strict JSONL rejects blank, non-object, duplicate-batch, and wrong-batch input", async (t) => {
  const cases = [
    ["blank line", (tasks) => `${JSON.stringify(proposal(tasks[0].batch_id, "tx_a"))}\n\n${JSON.stringify(proposal(tasks[1].batch_id, "tx_b"))}\n`],
    ["non-object line", () => `[]\n`],
    ["duplicate batch", (tasks) => `${JSON.stringify(proposal(tasks[0].batch_id, "tx_a"))}\n${JSON.stringify(proposal(tasks[0].batch_id, "tx_a"))}\n`],
    ["wrong batch transaction", (tasks) => `${JSON.stringify(proposal(tasks[0].batch_id, "tx_b"))}\n${JSON.stringify(proposal(tasks[1].batch_id, "tx_a"))}\n`],
  ];
  for (const [name, contents] of cases) {
    await t.test(name, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: "tx_a", date: "2025-11-01", payee: "Ads" });
      seedTransaction(db, { txId: "tx_b", date: "2025-11-02", payee: "Software" });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
      await writeFile(join(project, "work", "classification_proposals.jsonl"), contents(tasks));
      await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
    });
  }
});

test("resource limits reject oversized JSONL and overlong reasons", async (t) => {
  for (const kind of ["bytes", "reason"]) {
    await t.test(kind, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: "tx_limit", date: "2025-12-01", payee: "Ads" });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      if (kind === "bytes") {
        await writeFile(join(project, "work", "classification_proposals.jsonl"), " ".repeat(5 * 1024 * 1024 + 1));
      } else {
        await writeProposals(project, [proposal(task.batch_id, "tx_limit", { reason: "r".repeat(2001) })]);
      }
      await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /limit|exceed|invalid reason/i);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
    });
  }
});

test("resource limits explicitly bound JSONL lines and proposal count", async (t) => {
  for (const kind of ["lines", "proposals"]) {
    await t.test(kind, async (t) => {
      const project = await projectFixture(t);
      const db = createBookkeepingStore(":memory:");
      t.after(() => db.close());
      seedSource(db);
      seedTransaction(db, { txId: "tx_count_limit", date: "2025-12-04", payee: "Ads" });
      await generateClassificationTasks(db, { project, taxYear: 2025 });
      const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
      if (kind === "lines") {
        await writeFile(join(project, "work", "classification_proposals.jsonl"), `${Array(1001).fill("{}").join("\n")}\n`);
      } else {
        const line = proposal(task.batch_id, "tx_count_limit");
        line.proposals = Array(1001).fill(line.proposals[0]);
        await writeProposals(project, [line]);
      }
      await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }));
      const validation = JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8"));
      assert.ok(validation.errors.some((error) => error.includes(kind === "lines" ? "line limit" : "proposal count exceeds")));
    });
  }
});

test("tampered task source context fails closed before proposal mutation", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_tampered", date: "2025-12-05", payee: "Ads", amount: 125 });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const taskPath = join(project, "work", "classification_tasks.jsonl");
  const task = JSON.parse((await readFile(taskPath, "utf8")).trim());
  task.transactions[0].amount = 1;
  await writeFile(taskPath, `${JSON.stringify(task)}\n`);
  await writeProposals(project, [proposal(task.batch_id, "tx_tampered")]);
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /task.*amount|source context/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("failed import inside caller transaction rolls back only its savepoint", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_failure", date: "2025-12-02", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_failure")]);
  await symlink(join(project, "outside-validation.json"), join(project, "work", "classification_proposal_validation.json"));
  db.exec("BEGIN");
  db.prepare("CREATE TABLE caller_state (value TEXT)").run();
  db.prepare("INSERT INTO caller_state VALUES ('kept')").run();
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /symbolic link/i);
  assert.equal(db.prepare("SELECT value FROM caller_state").get().value, "kept");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
  db.exec("COMMIT");
});

test("proposal input refuses symbolic links without following them", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_proposal_link", date: "2025-12-03", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const outside = join(project, "outside-proposals.jsonl");
  await writeFile(outside, "{}\n");
  await symlink(outside, join(project, "work", "classification_proposals.jsonl"));
  await assert.rejects(importClassificationProposals(db, { project, taxYear: 2025 }), /symbolic link/i);
  assert.equal(await readFile(outside, "utf8"), "{}\n");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM classification_proposals").get().n, 0);
});

test("CLI wrappers enforce usage and refuse a symlinked bookkeeping database", async (t) => {
  const project = await projectFixture(t);
  const generateCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "generate-classification-tasks.mjs");
  const importCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "import-classification-proposals.mjs");
  for (const cli of [generateCli, importCli]) {
    const usage = spawnSync(process.execPath, [cli], { encoding: "utf8" });
    assert.notEqual(usage.status, 0);
    assert.match(usage.stderr, /Usage:.*--project/i);
  }
  const target = join(project, "outside.sqlite");
  await writeFile(target, "not sqlite");
  await symlink(target, join(project, "work", "bookkeeping.sqlite"));
  const result = spawnSync(process.execPath, [generateCli, "--project", project, "--tax-year", "2025"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bookkeeping\.sqlite cannot be a symbolic link/i);
});

test("both CLIs require an existing database and leave outputs unchanged when it is missing", async (t) => {
  const generateCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "generate-classification-tasks.mjs");
  const importCli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "import-classification-proposals.mjs");
  for (const [name, cli, output] of [
    ["generate", generateCli, "classification_tasks.jsonl"],
    ["import", importCli, "classification_proposal_validation.json"],
  ]) {
    await t.test(name, async (t) => {
      const project = await projectFixture(t);
      const outputPath = join(project, "work", output);
      await writeFile(outputPath, "sentinel\n");
      const result = spawnSync(process.execPath, [cli, "--project", project, "--tax-year", "2025"], { encoding: "utf8" });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /bookkeeping\.sqlite.*exist|missing/i);
      assert.equal(await readFile(outputPath, "utf8"), "sentinel\n");
      await assert.rejects(readFile(join(project, "work", "bookkeeping.sqlite")), { code: "ENOENT" });
    });
  }
});

test("import CLI owns its transaction and writes a passed validation artifact", async (t) => {
  const project = await projectFixture(t);
  const database = join(project, "work", "bookkeeping.sqlite");
  const db = createBookkeepingStore(database);
  seedSource(db);
  seedTransaction(db, { txId: "tx_cli_passed", date: "2025-12-06", payee: "Ads" });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_cli_passed")]);
  db.close();
  const cli = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "import-classification-proposals.mjs");
  const result = spawnSync(process.execPath, [cli, "--project", project, "--tax-year", "2025"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "passed");
  assert.equal(JSON.parse(await readFile(join(project, "work", "classification_proposal_validation.json"), "utf8")).status, "passed");
});

test("accepts and review-routes a Personal (non-deductible) proposal", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_personal", date: "2025-04-09", payee: "Chevron Personal", memo: "Family gas", amount: 60.84 });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_personal", {
    proposed_category: "Personal (non-deductible)",
    proposed_business_use_pct: 0,
    grounding_id: "irs_recordkeeping_page",
    reason: "Vendor and memo indicate personal use charged to a business account.",
  })]);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.reviewCount, 1);
  const row = db.prepare("SELECT status, proposed_category FROM classification_proposals WHERE tx_id = ?").get("tx_personal");
  assert.equal(row.status, "review-routed");
  assert.equal(row.proposed_category, "Personal (non-deductible)");
});

test("validates an Office expense identity proposal citing the schedule-c grounding", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_office", date: "2025-03-03", payee: "Office Depot", amount: 42.5 });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_office", {
    proposed_category: "Office expense",
    grounding_id: "irs_2025_schedule_c_instructions",
    reason: "Confirms the source-provided office expense Schedule C category.",
  })]);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.proposalCount, 1);
  assert.equal(
    db.prepare("SELECT proposed_category FROM classification_proposals WHERE tx_id = ?").get("tx_office").proposed_category,
    "Office expense",
  );
});

test("accepts proposals in the llc2/llc3 dataset categories", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  const cases = [
    ["tx_cf", "Cornerstone Brokerage", "Commissions & fees"],
    ["tx_ot", "Misc Vendor", "Other"],
    ["tx_rt", "Landlord", "Rent-other"],
    ["tx_tel", "Verizon", "Telephone"],
  ];
  for (const [txId, payee] of cases) {
    seedTransaction(db, { txId, date: "2025-03-03", payee });
  }
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const tasks = (await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  const catByTx = new Map(cases.map(([txId, , cat]) => [txId, cat]));
  const lines = tasks.map((task) => proposal(task.batch_id, task.transactions[0].tx_id, {
    proposed_category: catByTx.get(task.transactions[0].tx_id),
    grounding_id: "irs_2025_schedule_c_instructions",
    reason: "Dataset category confirmation.",
  }));
  await writeProposals(project, lines);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.proposalCount, 4);
  const persisted = db.prepare("SELECT proposed_category FROM classification_proposals").all()
    .map((r) => r.proposed_category).sort();
  assert.deepEqual(persisted, ["Commissions & fees", "Other", "Rent-other", "Telephone"]);
});

test("review-routed proposal upgrades the staging default to the proposed category (preliminary)", async (t) => {
  const project = await projectFixture(t);
  const db = createBookkeepingStore(":memory:");
  t.after(() => db.close());
  seedSource(db);
  seedTransaction(db, { txId: "tx_prelim", date: "2025-05-05", payee: "Ads", amount: 900 });
  insertExpenseClassification(db, {
    txId: "tx_prelim", prelimCategory: "Other / CPA classify", scheduleCLineStaging: "CPA classify",
    businessUsePct: 0, deductibleStagingAmount: 0, personalAmount: 900,
    ruleId: "rule_staging", groundingId: "irs_recordkeeping_page", confidence: 0.5,
    reviewStatus: "Needs review", reviewReason: "Staged",
  });
  await generateClassificationTasks(db, { project, taxYear: 2025 });
  const task = JSON.parse((await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8")).trim());
  await writeProposals(project, [proposal(task.batch_id, "tx_prelim")]);
  const result = await importClassificationProposals(db, { project, taxYear: 2025 });
  assert.equal(result.reviewCount, 1);
  assert.equal(result.acceptedCount, 0);
  const c = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get("tx_prelim");
  assert.equal(c.prelim_category, "Advertising");
  assert.equal(c.review_status, "Needs review");
  assert.equal(c.business_use_pct, 100);
  assert.equal(c.deductible_staging_amount, 900);
  assert.equal(c.personal_amount, 0);
  assert.equal(c.grounding_id, "irs_2025_schedule_c_instructions");
  const review = db.prepare("SELECT * FROM review_items WHERE object_id = ? AND object_type = 'classification_proposal'").get("tx_prelim");
  assert.ok(review, "review item still created");
});
