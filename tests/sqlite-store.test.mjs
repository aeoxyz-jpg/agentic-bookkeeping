import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBookkeepingStore,
  insertAuditEvent,
  insertEvidenceLink,
  insertExpenseClassification,
  insertGroundingRules,
  insertIncomeItem,
  insertLedgerTransaction,
  insertReviewItem,
  insertSourceDocument,
  insertUserAnswer,
  insertValidationResult,
  insertVarianceItem,
  listAuditEvents,
  listEvidenceLinks,
  listGroundingRules,
  listIncomeItems,
  listPackageRuns,
  listReviewItems,
  listSourceDocuments,
  listTransactions,
  listUserAnswers,
  listValidationResults,
  listVarianceItems,
  recordPackageRun,
} from "../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";
import { GROUNDING_RULES } from "../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "bookkeeping-store-"));
  const dbPath = join(dir, "test.sqlite");
  const store = createBookkeepingStore(dbPath);

  try {
    await fn(store);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function withTempDbPath(fn) {
  const dir = await mkdtemp(join(tmpdir(), "bookkeeping-store-"));
  const dbPath = join(dir, "test.sqlite");

  try {
    await fn(dbPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function createLegacyEvidenceLinksTable(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE evidence_links (
      evidence_id TEXT PRIMARY KEY,
      tx_id TEXT,
      income_id TEXT,
      source_doc_id TEXT NOT NULL,
      evidence_type TEXT NOT NULL,
      match_method TEXT NOT NULL,
      match_confidence REAL NOT NULL,
      required_fields_present TEXT NOT NULL,
      missing_fields TEXT NOT NULL,
      duplicate_risk INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.close();
}

function createLegacyEvidenceLinksTableWithForeignKeysMissingColumns(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE source_documents (
      source_id TEXT PRIMARY KEY
    );
    CREATE TABLE ledger_transactions (
      tx_id TEXT PRIMARY KEY
    );
    CREATE TABLE income_items (
      income_id TEXT PRIMARY KEY
    );
    CREATE TABLE evidence_links (
      evidence_id TEXT PRIMARY KEY,
      tx_id TEXT REFERENCES ledger_transactions(tx_id),
      income_id TEXT REFERENCES income_items(income_id),
      source_doc_id TEXT NOT NULL REFERENCES source_documents(source_id),
      match_confidence REAL NOT NULL,
      required_fields_present TEXT NOT NULL,
      missing_fields TEXT NOT NULL,
      duplicate_risk INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.prepare("INSERT INTO source_documents (source_id) VALUES ('legacy_source')").run();
  db.prepare("INSERT INTO ledger_transactions (tx_id) VALUES ('legacy_tx')").run();
  db.close();
}

test("store persists bookkeeping records and exposes classified transactions", async () => {
  await withStore(async (store) => {
    const replacementGroundingRule = {
      ...GROUNDING_RULES[0],
      groundingId: "irs_2024_schedule_c_instructions",
      taxYear: 2024,
      sourceDoc: "Replacement 2024 Schedule C instructions",
    };
    insertGroundingRules(store, GROUNDING_RULES);
    insertGroundingRules(store, [replacementGroundingRule]);

    insertSourceDocument(store, {
      sourceId: "src_amex",
      fileName: "mock_credit_card_transaction_statements_2025.xlsx",
      docType: "credit_card_workbook",
      institution: "Amex",
      platform: "",
      accountLast4: "0001",
      taxYear: 2025,
      periodStart: "2025-01-01",
      periodEnd: "2025-03-31",
      hash: "hash-amex",
      extractionStatus: "loaded",
      pageCount: 0,
      rowCount: 8,
      version: 1,
    });

    insertSourceDocument(store, {
      sourceId: "src_amex_2024",
      fileName: "mock_credit_card_transaction_statements_2024.xlsx",
      docType: "credit_card_workbook",
      institution: "Amex",
      platform: "",
      accountLast4: "0001",
      taxYear: 2024,
      periodStart: "2024-01-01",
      periodEnd: "2024-03-31",
      hash: "hash-amex-2024",
      extractionStatus: "loaded",
      pageCount: 0,
      rowCount: 2,
      version: 1,
    });

    insertIncomeItem(store, {
      incomeId: "income_1",
      sourceId: "src_amex",
      payer: "Stripe",
      platform: "Stripe",
      grossReceipts: 1250,
      refunds: 25,
      fees: 38.5,
      netDeposit: 1186.5,
      depositAccount: "Business Checking",
      related1099: "1099-K",
      tieoutStatus: "matched",
      varianceReason: "",
    });

    insertIncomeItem(store, {
      incomeId: "income_2024",
      sourceId: "src_amex_2024",
      payer: "Stripe",
      platform: "Stripe",
      grossReceipts: 500,
      refunds: 0,
      fees: 15,
      netDeposit: 485,
      depositAccount: "Business Checking",
      related1099: "",
      tieoutStatus: "matched",
      varianceReason: "",
    });

    insertLedgerTransaction(store, {
      txId: "tx_1",
      sourceId: "src_amex",
      sourceLocation: "Amex_Blue_Business!A5:N5",
      transactionDate: "2025-01-05",
      postDate: "2025-01-07",
      amount: 186.44,
      direction: "outflow",
      payee: "STAPLES 1842",
      memo: "Printer paper, envelopes, toner",
      account: "Amex_Blue_Business",
      normalizedPayee: "STAPLES",
      duplicateGroupId: "",
      extractionConfidence: 1,
    });

    insertLedgerTransaction(store, {
      txId: "tx_unclassified",
      sourceId: "src_amex",
      sourceLocation: "Amex_Blue_Business!A6:N6",
      transactionDate: "2025-01-08",
      postDate: "2025-01-09",
      amount: 42,
      direction: "outflow",
      payee: "UNKNOWN VENDOR",
      memo: "Needs classification",
      account: "Amex_Blue_Business",
      normalizedPayee: "UNKNOWN VENDOR",
      duplicateGroupId: "",
      extractionConfidence: 0.8,
    });

    insertLedgerTransaction(store, {
      txId: "tx_2024",
      sourceId: "src_amex_2024",
      sourceLocation: "Amex_Blue_Business!A5:N5",
      transactionDate: "2024-01-05",
      postDate: "2024-01-07",
      amount: 75,
      direction: "outflow",
      payee: "STAPLES 1842",
      memo: "Prior-year office supplies",
      account: "Amex_Blue_Business",
      normalizedPayee: "STAPLES",
      duplicateGroupId: "",
      extractionConfidence: 1,
    });

    insertExpenseClassification(store, {
      txId: "tx_1",
      prelimCategory: "Office supplies",
      scheduleCLineStaging: "Schedule C - Supplies",
      businessUsePct: 100,
      deductibleStagingAmount: 186.44,
      personalAmount: 0,
      ruleId: "category_office_supplies",
      groundingId: "irs_2025_pub_334",
      confidence: 0.95,
      reviewStatus: "Ready",
      reviewReason: "",
    });

    insertReviewItem(store, {
      reviewId: "review_1",
      objectType: "transaction",
      objectId: "tx_1",
      severity: "warning",
      owner: "user",
      question: "Attach receipt for STAPLES 1842.",
      reason: "Receipt or invoice should be attached before filing.",
      groundingId: "irs_recordkeeping_page",
      status: "open",
      resolution: "",
    });

    insertAuditEvent(store, {
      eventId: "audit_1",
      actor: "system",
      action: "import-transaction",
      inputRefs: "src_amex",
      outputRefs: "tx_1",
      confidence: 1,
      previousValue: "",
      newValue: "Office supplies",
      reason: "Imported from mock workbook.",
      sourceHashes: "hash-amex",
    });

    recordPackageRun(store, {
      packageRunId: "pkg_1",
      taxYear: 2025,
      status: "Draft",
      sourceHashes: "hash-amex",
      groundingVersions: "irs_2025_pub_334",
      validationSummary: "1 warning",
      workbookPath: "/tmp/pkg.xlsx",
      pdfPath: "",
      zipManifestPath: "",
    });

    recordPackageRun(store, {
      packageRunId: "pkg_2024",
      taxYear: 2024,
      status: "Draft",
      sourceHashes: "hash-amex-2024",
      groundingVersions: "irs_2024_schedule_c_instructions",
      validationSummary: "prior-year validation",
      workbookPath: "/tmp/pkg-2024.xlsx",
      pdfPath: "",
      zipManifestPath: "",
    });

    insertEvidenceLink(store, {
      evidenceId: "evidence_1",
      txId: "tx_1",
      incomeId: null,
      sourceDocId: "src_amex",
      evidenceType: "statement-row",
      matchMethod: "source-location",
      matchConfidence: 1,
      requiredFieldsPresent: ["date", "amount", "payee"],
      missingFields: [],
      duplicateRisk: false,
    });

    insertEvidenceLink(store, {
      evidenceId: "evidence_2024",
      txId: "tx_2024",
      incomeId: null,
      sourceDocId: "src_amex_2024",
      evidenceType: "statement-row",
      matchMethod: "source-location",
      matchConfidence: 1,
      requiredFieldsPresent: ["date", "amount", "payee"],
      missingFields: [],
      duplicateRisk: false,
    });

    insertUserAnswer(store, {
      answerId: "answer_1",
      reviewId: "review_1",
      answerText: "Receipt uploaded.",
      answeredBy: "user",
      appliesTo: "tx_1",
    });

    insertValidationResult(store, {
      validationId: "validation_1",
      packageRunId: "pkg_1",
      severity: "warning",
      code: "missing_receipt",
      message: "Receipt needed before filing.",
      objectType: "transaction",
      objectId: "tx_1",
    });

    insertValidationResult(store, {
      validationId: "validation_2024",
      packageRunId: "pkg_2024",
      severity: "warning",
      code: "prior_year_validation",
      message: "Prior-year validation should stay scoped.",
      objectType: "transaction",
      objectId: "tx_2024",
    });

    insertVarianceItem(store, {
      varianceId: "variance_1",
      packageRunId: "pkg_1",
      checkName: "income_tieout",
      sourceA: "gross_receipts",
      sourceB: "bank_deposits",
      amount: 0,
      status: "matched",
      owner: "system",
      resolution: "",
    });

    insertVarianceItem(store, {
      varianceId: "variance_2024",
      packageRunId: "pkg_2024",
      checkName: "prior_year_tieout",
      sourceA: "gross_receipts",
      sourceB: "bank_deposits",
      amount: 0,
      status: "matched",
      owner: "system",
      resolution: "",
    });

    const groundingRules = listGroundingRules(store);
    assert.equal(groundingRules.length, GROUNDING_RULES.length);
    for (const taxYear of [2025, 2024, 0]) {
      assert.equal(
        listGroundingRules(store, { taxYear }).length,
        GROUNDING_RULES.filter((rule) => rule.taxYear === taxYear).length
      );
    }
    assert.equal(
      groundingRules.find(
        (rule) => rule.grounding_id === replacementGroundingRule.groundingId
      ).source_doc,
      replacementGroundingRule.sourceDoc
    );
    assert.equal(
      groundingRules.find((rule) => rule.grounding_id === "irs_2025_pub_334")
        .allowed_agent_actions,
      JSON.stringify(
        GROUNDING_RULES.find((rule) => rule.groundingId === "irs_2025_pub_334")
          .allowedAgentActions
      )
    );

    const transactions = listTransactions(store);
    assert.equal(transactions.length, 3);
    const classified = transactions.find((tx) => tx.tx_id === "tx_1");
    assert.equal(classified.tax_year, 2025);
    assert.equal(classified.prelim_category, "Office supplies");
    assert.equal(classified.schedule_c_line_staging, "Schedule C - Supplies");
    assert.equal(classified.business_use_pct, 100);
    assert.equal(classified.deductible_staging_amount, 186.44);
    assert.equal(classified.personal_amount, 0);
    assert.equal(classified.grounding_id, "irs_2025_pub_334");
    assert.equal(classified.classification_confidence, 0.95);
    assert.equal(classified.review_status, "Ready");
    assert.equal(classified.review_reason, "");

    const unclassified = transactions.find((tx) => tx.tx_id === "tx_unclassified");
    assert.equal(unclassified.tax_year, 2025);
    assert.equal(unclassified.prelim_category, null);
    assert.equal(unclassified.schedule_c_line_staging, null);
    assert.equal(unclassified.business_use_pct, null);
    assert.equal(unclassified.deductible_staging_amount, null);
    assert.equal(unclassified.personal_amount, null);
    assert.equal(unclassified.grounding_id, null);
    assert.equal(unclassified.classification_confidence, null);
    assert.equal(unclassified.review_status, null);
    assert.equal(unclassified.review_reason, null);

    assert.deepEqual(
      listTransactions(store, { taxYear: 2025 }).map((tx) => tx.tx_id),
      ["tx_1", "tx_unclassified"]
    );
    assert.deepEqual(
      listTransactions(store, { taxYear: 2024 }).map((tx) => tx.tx_id),
      ["tx_2024"]
    );

    assert.equal(listSourceDocuments(store).length, 2);
    assert.equal(listSourceDocuments(store, { taxYear: 2025 }).length, 1);
    assert.equal(listSourceDocuments(store, { taxYear: 2024 }).length, 1);
    assert.equal(listIncomeItems(store).length, 2);
    assert.equal(listIncomeItems(store, { taxYear: 2025 }).length, 1);
    assert.equal(listIncomeItems(store, { taxYear: 2024 }).length, 1);
    assert.equal(listReviewItems(store).length, 1);
    assert.equal(listAuditEvents(store).length, 1);
    assert.equal(listEvidenceLinks(store).length, 2);
    assert.equal(listEvidenceLinks(store)[0].tx_id, "tx_1");
    assert.equal(listEvidenceLinks(store)[0].income_id, null);
    assert.deepEqual(
      listEvidenceLinks(store, { taxYear: 2025 }).map((link) => link.evidence_id),
      ["evidence_1"]
    );
    assert.equal(listUserAnswers(store).length, 1);
    assert.equal(listPackageRuns(store).length, 2);
    assert.equal(listValidationResults(store).length, 2);
    assert.deepEqual(
      listValidationResults(store, { taxYear: 2025 }).map(
        (result) => result.validation_id
      ),
      ["validation_1"]
    );
    assert.equal(listVarianceItems(store).length, 2);
    assert.deepEqual(
      listVarianceItems(store, { taxYear: 2025 }).map((item) => item.variance_id),
      ["variance_1"]
    );
  });
});

test("ledger_transactions stores and exposes a nullable external_ref", async () => {
  await withStore(async (store) => {
    insertSourceDocument(store, {
      sourceId: "src_x", fileName: "checking.csv", docType: "bank_csv",
      institution: "bank", platform: "", accountLast4: "", taxYear: 2025,
      periodStart: "2025-01-01", periodEnd: "2025-12-31", hash: "h",
      extractionStatus: "loaded", pageCount: 0, rowCount: 1, version: 1,
    });
    insertLedgerTransaction(store, {
      txId: "tx_ext", sourceId: "src_x", sourceLocation: "checking.csv!2",
      transactionDate: "2025-02-01", postDate: "2025-02-01", amount: 10,
      direction: "inflow", payee: "Client", account: "checking",
      normalizedPayee: "CLIENT", extractionConfidence: 1,
      externalRef: "llc1-T00001",
    });
    insertLedgerTransaction(store, {
      txId: "tx_noext", sourceId: "src_x", sourceLocation: "checking.csv!3",
      transactionDate: "2025-02-02", postDate: "2025-02-02", amount: 20,
      direction: "outflow", payee: "Vendor", account: "checking",
      normalizedPayee: "VENDOR", extractionConfidence: 1,
    });
    const byId = new Map(listTransactions(store).map((t) => [t.tx_id, t]));
    assert.equal(byId.get("tx_ext").external_ref, "llc1-T00001");
    assert.equal(byId.get("tx_noext").external_ref, null);
  });
});

test("foreign keys reject dangling repository relationships", async () => {
  await withStore(async (store) => {
    assert.throws(
      () =>
        insertEvidenceLink(store, {
          evidenceId: "evidence_dangling",
          txId: null,
          incomeId: null,
          sourceDocId: "missing_source",
          evidenceType: "statement-row",
          matchMethod: "source-location",
          matchConfidence: 1,
          requiredFieldsPresent: [],
          missingFields: [],
          duplicateRisk: false,
        }),
      /constraint/i
    );

    assert.throws(
      () =>
        insertValidationResult(store, {
          validationId: "validation_dangling",
          packageRunId: "missing_package",
          severity: "error",
          code: "missing_package",
          message: "Package run must exist.",
          objectType: "package",
          objectId: "missing_package",
        }),
      /constraint/i
    );
  });
});

test("createBookkeepingStore repairs empty legacy evidence_links table without foreign keys", async () => {
  await withTempDbPath(async (dbPath) => {
    createLegacyEvidenceLinksTable(dbPath);

    const store = createBookkeepingStore(dbPath);

    try {
      assert.deepEqual(
        store
          .prepare("PRAGMA foreign_key_list(evidence_links)")
          .all()
          .map((fk) => `${fk.from}->${fk.table}.${fk.to}`)
          .sort(),
        [
          "income_id->income_items.income_id",
          "source_doc_id->source_documents.source_id",
          "tx_id->ledger_transactions.tx_id",
        ]
      );
      assert.equal(store.prepare("PRAGMA user_version").get().user_version, 1);
    } finally {
      store.close();
    }
  });
});

test("createBookkeepingStore rejects non-empty legacy evidence_links table without foreign keys", async () => {
  await withTempDbPath(async (dbPath) => {
    createLegacyEvidenceLinksTable(dbPath);
    const legacy = new DatabaseSync(dbPath);
    legacy
      .prepare(
        `INSERT INTO evidence_links (
          evidence_id,
          tx_id,
          income_id,
          source_doc_id,
          evidence_type,
          match_method,
          match_confidence,
          required_fields_present,
          missing_fields,
          duplicate_risk
        ) VALUES (
          'legacy_evidence',
          'missing_tx',
          NULL,
          'missing_source',
          'statement-row',
          'source-location',
          1,
          '[]',
          '[]',
          0
        )`
      )
      .run();
    legacy.close();

    assert.throws(
      () => createBookkeepingStore(dbPath),
      /evidence_links.*migrate.*manually/i
    );
  });
});

test("createBookkeepingStore rejects non-empty legacy evidence_links table missing canonical columns", async () => {
  await withTempDbPath(async (dbPath) => {
    createLegacyEvidenceLinksTableWithForeignKeysMissingColumns(dbPath);
    const legacy = new DatabaseSync(dbPath);
    legacy
      .prepare(
        `INSERT INTO evidence_links (
          evidence_id,
          tx_id,
          income_id,
          source_doc_id,
          match_confidence,
          required_fields_present,
          missing_fields,
          duplicate_risk
        ) VALUES (
          'legacy_evidence',
          'legacy_tx',
          NULL,
          'legacy_source',
          1,
          '[]',
          '[]',
          0
        )`
      )
      .run();
    legacy.close();

    assert.throws(
      () => createBookkeepingStore(dbPath),
      /evidence_links.*migrate.*manually/i
    );
  });
});

test("listPackageRuns can be scoped by tax year", async () => {
  await withStore(async (store) => {
    recordPackageRun(store, {
      packageRunId: "pkg_2024",
      taxYear: 2024,
      status: "Draft",
      sourceHashes: "hash-2024",
      groundingVersions: "irs_2024",
      validationSummary: "ok",
      workbookPath: "/tmp/pkg-2024.xlsx",
    });
    recordPackageRun(store, {
      packageRunId: "pkg_2025",
      taxYear: 2025,
      status: "Draft",
      sourceHashes: "hash-2025",
      groundingVersions: "irs_2025",
      validationSummary: "ok",
      workbookPath: "/tmp/pkg-2025.xlsx",
    });

    assert.deepEqual(
      listPackageRuns(store).map((run) => run.package_run_id),
      ["pkg_2024", "pkg_2025"]
    );
    assert.deepEqual(
      listPackageRuns(store, { taxYear: 2025 }).map((run) => run.package_run_id),
      ["pkg_2025"]
    );
  });
});
