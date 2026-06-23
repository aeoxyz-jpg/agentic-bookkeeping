import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS source_documents (
  source_id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  institution TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  account_last4 TEXT NOT NULL DEFAULT '',
  tax_year INTEGER NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  hash TEXT NOT NULL,
  imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  extraction_status TEXT NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 0,
  row_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS ledger_transactions (
  tx_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_documents(source_id),
  source_location TEXT NOT NULL,
  transaction_date TEXT NOT NULL,
  post_date TEXT NOT NULL,
  amount REAL NOT NULL,
  direction TEXT NOT NULL,
  payee TEXT NOT NULL,
  memo TEXT NOT NULL DEFAULT '',
  account TEXT NOT NULL,
  normalized_payee TEXT NOT NULL,
  duplicate_group_id TEXT NOT NULL DEFAULT '',
  extraction_confidence REAL NOT NULL,
  external_ref TEXT
);

CREATE TABLE IF NOT EXISTS income_items (
  income_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_documents(source_id),
  payer TEXT NOT NULL,
  platform TEXT NOT NULL,
  gross_receipts REAL NOT NULL,
  refunds REAL NOT NULL,
  fees REAL NOT NULL,
  net_deposit REAL NOT NULL,
  deposit_account TEXT NOT NULL,
  related_1099 TEXT NOT NULL DEFAULT '',
  tieout_status TEXT NOT NULL DEFAULT 'unchecked',
  variance_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS expense_classifications (
  tx_id TEXT PRIMARY KEY REFERENCES ledger_transactions(tx_id),
  prelim_category TEXT NOT NULL,
  schedule_c_line_staging TEXT NOT NULL,
  business_use_pct REAL NOT NULL,
  deductible_staging_amount REAL NOT NULL,
  personal_amount REAL NOT NULL,
  rule_id TEXT NOT NULL,
  grounding_id TEXT NOT NULL,
  confidence REAL NOT NULL,
  review_status TEXT NOT NULL,
  review_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS income_classifications (
  tx_id TEXT PRIMARY KEY REFERENCES ledger_transactions(tx_id),
  income_category TEXT NOT NULL,
  schedule_c_line_staging TEXT NOT NULL,
  included_in_income INTEGER NOT NULL,
  grounding_id TEXT NOT NULL,
  confidence REAL NOT NULL,
  review_status TEXT NOT NULL,
  review_reason TEXT NOT NULL DEFAULT '',
  nets_against_category TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS classification_proposals (
  proposal_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  task_digest TEXT NOT NULL CHECK(length(task_digest) = 64),
  tx_id TEXT NOT NULL UNIQUE REFERENCES ledger_transactions(tx_id),
  proposed_category TEXT NOT NULL,
  proposed_business_use_pct REAL NOT NULL CHECK(proposed_business_use_pct >= 0 AND proposed_business_use_pct <= 100),
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  grounding_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  needs_user_question INTEGER NOT NULL CHECK(needs_user_question IN (0, 1)),
  question TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('accepted', 'review-routed')),
  model_context TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS evidence_links (
  evidence_id TEXT PRIMARY KEY,
  tx_id TEXT REFERENCES ledger_transactions(tx_id),
  income_id TEXT REFERENCES income_items(income_id),
  source_doc_id TEXT NOT NULL REFERENCES source_documents(source_id),
  evidence_type TEXT NOT NULL,
  match_method TEXT NOT NULL,
  match_confidence REAL NOT NULL,
  required_fields_present TEXT NOT NULL,
  missing_fields TEXT NOT NULL,
  duplicate_risk INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS review_items (
  review_id TEXT PRIMARY KEY,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  owner TEXT NOT NULL,
  question TEXT NOT NULL,
  reason TEXT NOT NULL,
  grounding_id TEXT NOT NULL,
  status TEXT NOT NULL,
  resolution TEXT NOT NULL DEFAULT '',
  resolved_by TEXT NOT NULL DEFAULT '',
  resolved_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS grounding_rules (
  grounding_id TEXT PRIMARY KEY,
  tax_year INTEGER NOT NULL,
  rule_area TEXT NOT NULL,
  source_doc TEXT NOT NULL,
  doc_version_date TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_excerpt_summary TEXT NOT NULL,
  allowed_agent_actions TEXT NOT NULL,
  review_required_when TEXT NOT NULL,
  freshness_status TEXT NOT NULL,
  last_checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_answers (
  answer_id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES review_items(review_id),
  answer_text TEXT NOT NULL,
  answered_by TEXT NOT NULL,
  answered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  applies_to TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  input_refs TEXT NOT NULL,
  output_refs TEXT NOT NULL,
  confidence REAL NOT NULL,
  previous_value TEXT NOT NULL DEFAULT '',
  new_value TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  source_hashes TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS package_runs (
  package_run_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  tax_year INTEGER NOT NULL,
  status TEXT NOT NULL,
  source_hashes TEXT NOT NULL,
  grounding_versions TEXT NOT NULL,
  validation_summary TEXT NOT NULL,
  workbook_path TEXT NOT NULL,
  pdf_path TEXT NOT NULL DEFAULT '',
  zip_manifest_path TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS validation_results (
  validation_id TEXT PRIMARY KEY,
  package_run_id TEXT NOT NULL REFERENCES package_runs(package_run_id),
  severity TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  object_type TEXT NOT NULL DEFAULT '',
  object_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS variance_items (
  variance_id TEXT PRIMARY KEY,
  package_run_id TEXT NOT NULL REFERENCES package_runs(package_run_id),
  check_name TEXT NOT NULL,
  source_a TEXT NOT NULL,
  source_b TEXT NOT NULL,
  amount REAL NOT NULL,
  status TEXT NOT NULL,
  owner TEXT NOT NULL,
  resolution TEXT NOT NULL DEFAULT ''
);
`;

const CANONICAL_FOREIGN_KEYS = {
  classification_proposals: [
    { from: "tx_id", table: "ledger_transactions", to: "tx_id" },
  ],
  evidence_links: [
    { from: "tx_id", table: "ledger_transactions", to: "tx_id" },
    { from: "income_id", table: "income_items", to: "income_id" },
    { from: "source_doc_id", table: "source_documents", to: "source_id" },
  ],
  validation_results: [
    { from: "package_run_id", table: "package_runs", to: "package_run_id" },
  ],
  variance_items: [
    { from: "package_run_id", table: "package_runs", to: "package_run_id" },
  ],
};

const CANONICAL_REQUIRED_COLUMNS = {
  classification_proposals: [
    "proposal_id",
    "batch_id",
    "task_digest",
    "tx_id",
    "proposed_category",
    "proposed_business_use_pct",
    "confidence",
    "grounding_id",
    "reason",
    "needs_user_question",
    "question",
    "status",
    "model_context",
    "created_at",
    "updated_at",
  ],
  evidence_links: [
    "evidence_id",
    "tx_id",
    "income_id",
    "source_doc_id",
    "evidence_type",
    "match_method",
    "match_confidence",
    "required_fields_present",
    "missing_fields",
    "duplicate_risk",
  ],
  validation_results: [
    "validation_id",
    "package_run_id",
    "severity",
    "code",
    "message",
    "object_type",
    "object_id",
  ],
  variance_items: [
    "variance_id",
    "package_run_id",
    "check_name",
    "source_a",
    "source_b",
    "amount",
    "status",
    "owner",
    "resolution",
  ],
};

export function createBookkeepingStore(dbPath = ":memory:") {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN");
    db.exec(SCHEMA_SQL);
    ensureCompatibleSchema(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failures when SQLite already unwound the transaction.
    }
    db.close();
    throw error;
  }
}

function ensureCompatibleSchema(db) {
  for (const [tableName, expectedForeignKeys] of Object.entries(CANONICAL_FOREIGN_KEYS)) {
    const actualForeignKeys = db
      .prepare(`PRAGMA foreign_key_list(${tableName})`)
      .all();
    const missingColumns = missingRequiredColumns(
      db,
      tableName,
      CANONICAL_REQUIRED_COLUMNS[tableName]
    );

    if (
      foreignKeysMatch(actualForeignKeys, expectedForeignKeys) &&
      missingColumns.length === 0
    ) {
      continue;
    }

    const { row_count: rowCount } = db
      .prepare(`SELECT COUNT(*) AS row_count FROM ${tableName}`)
      .get();

    if (rowCount > 0) {
      throw new Error(
        `SQLite schema table ${tableName} is incompatible with the canonical foreign key or column structure and contains existing rows. Export or migrate this data manually before opening it with createBookkeepingStore.`
      );
    }

    db.exec(`DROP TABLE ${tableName}`);
    db.exec(SCHEMA_SQL);
  }
}

function missingRequiredColumns(db, tableName, requiredColumns) {
  const actualColumns = new Set(
    db.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)
  );

  return requiredColumns.filter((columnName) => !actualColumns.has(columnName));
}

function foreignKeysMatch(actualForeignKeys, expectedForeignKeys) {
  if (actualForeignKeys.length !== expectedForeignKeys.length) {
    return false;
  }

  return expectedForeignKeys.every((expected) =>
    actualForeignKeys.some(
      (actual) =>
        actual.from === expected.from &&
        actual.table === expected.table &&
        actual.to === expected.to
    )
  );
}

function execute(db, sql, params) {
  db.prepare(sql).run(params);
}

function all(db, sql, params) {
  const statement = db.prepare(sql);
  return params === undefined ? statement.all() : statement.all(params);
}

function hasTaxYear(options) {
  return options.taxYear !== undefined && options.taxYear !== null;
}

function serializeList(value) {
  return Array.isArray(value) ? JSON.stringify(value) : String(value ?? "");
}

export function insertSourceDocument(db, source) {
  execute(
    db,
    `INSERT OR REPLACE INTO source_documents (
      source_id,
      file_name,
      doc_type,
      institution,
      platform,
      account_last4,
      tax_year,
      period_start,
      period_end,
      hash,
      extraction_status,
      page_count,
      row_count,
      version
    ) VALUES (
      :sourceId,
      :fileName,
      :docType,
      :institution,
      :platform,
      :accountLast4,
      :taxYear,
      :periodStart,
      :periodEnd,
      :hash,
      :extractionStatus,
      :pageCount,
      :rowCount,
      :version
    )`,
    {
      platform: "",
      accountLast4: "",
      pageCount: 0,
      rowCount: 0,
      version: 1,
      ...source,
    }
  );
}

export function insertLedgerTransaction(db, tx) {
  execute(
    db,
    `INSERT OR REPLACE INTO ledger_transactions (
      tx_id,
      source_id,
      source_location,
      transaction_date,
      post_date,
      amount,
      direction,
      payee,
      memo,
      account,
      normalized_payee,
      duplicate_group_id,
      extraction_confidence,
      external_ref
    ) VALUES (
      :txId,
      :sourceId,
      :sourceLocation,
      :transactionDate,
      :postDate,
      :amount,
      :direction,
      :payee,
      :memo,
      :account,
      :normalizedPayee,
      :duplicateGroupId,
      :extractionConfidence,
      :externalRef
    )`,
    {
      memo: "",
      duplicateGroupId: "",
      externalRef: null,
      ...tx,
    }
  );
}

export function insertIncomeItem(db, item) {
  execute(
    db,
    `INSERT OR REPLACE INTO income_items (
      income_id,
      source_id,
      payer,
      platform,
      gross_receipts,
      refunds,
      fees,
      net_deposit,
      deposit_account,
      related_1099,
      tieout_status,
      variance_reason
    ) VALUES (
      :incomeId,
      :sourceId,
      :payer,
      :platform,
      :grossReceipts,
      :refunds,
      :fees,
      :netDeposit,
      :depositAccount,
      :related1099,
      :tieoutStatus,
      :varianceReason
    )`,
    {
      related1099: "",
      tieoutStatus: "unchecked",
      varianceReason: "",
      ...item,
    }
  );
}

export function insertExpenseClassification(db, classification) {
  execute(
    db,
    `INSERT OR REPLACE INTO expense_classifications (
      tx_id,
      prelim_category,
      schedule_c_line_staging,
      business_use_pct,
      deductible_staging_amount,
      personal_amount,
      rule_id,
      grounding_id,
      confidence,
      review_status,
      review_reason
    ) VALUES (
      :txId,
      :prelimCategory,
      :scheduleCLineStaging,
      :businessUsePct,
      :deductibleStagingAmount,
      :personalAmount,
      :ruleId,
      :groundingId,
      :confidence,
      :reviewStatus,
      :reviewReason
    )`,
    {
      reviewReason: "",
      ...classification,
    }
  );
}

export function insertIncomeClassification(db, classification) {
  execute(
    db,
    `INSERT OR REPLACE INTO income_classifications (
      tx_id, income_category, schedule_c_line_staging, included_in_income,
      grounding_id, confidence, review_status, review_reason, nets_against_category
    ) VALUES (
      :txId, :incomeCategory, :scheduleCLineStaging, :includedInIncome,
      :groundingId, :confidence, :reviewStatus, :reviewReason, :netsAgainstCategory
    )`,
    { reviewReason: "", netsAgainstCategory: "", ...classification }
  );
}

export function listIncomeClassifications(db, options = {}) {
  const where = hasTaxYear(options) ? "WHERE s.tax_year = :taxYear" : "";
  return all(
    db,
    `SELECT ic.*, t.amount, t.payee, t.account, t.transaction_date, s.tax_year AS tax_year
    FROM income_classifications AS ic
    JOIN ledger_transactions AS t ON t.tx_id = ic.tx_id
    JOIN source_documents AS s ON s.source_id = t.source_id
    ${where}
    ORDER BY t.transaction_date, ic.tx_id`,
    hasTaxYear(options) ? { taxYear: options.taxYear } : undefined
  );
}

export function insertClassificationProposal(db, proposal) {
  execute(
    db,
    `INSERT INTO classification_proposals (
      proposal_id, batch_id, tx_id, proposed_category, proposed_business_use_pct,
      task_digest, confidence, grounding_id, reason, needs_user_question, question, status,
      model_context
    ) VALUES (
      :proposalId, :batchId, :txId, :proposedCategory, :proposedBusinessUsePct,
      :taskDigest, :confidence, :groundingId, :reason, :needsUserQuestion, :question, :status,
      :modelContext
    )`,
    {
      ...proposal,
      needsUserQuestion: proposal.needsUserQuestion ? 1 : 0,
      modelContext: JSON.stringify(proposal.modelContext),
    }
  );
}

export function insertReviewItem(db, item) {
  execute(
    db,
    `INSERT OR REPLACE INTO review_items (
      review_id,
      object_type,
      object_id,
      severity,
      owner,
      question,
      reason,
      grounding_id,
      status,
      resolution,
      resolved_by,
      resolved_at
    ) VALUES (
      :reviewId,
      :objectType,
      :objectId,
      :severity,
      :owner,
      :question,
      :reason,
      :groundingId,
      :status,
      :resolution,
      :resolvedBy,
      :resolvedAt
    )`,
    {
      resolution: "",
      resolvedBy: "",
      resolvedAt: "",
      ...item,
    }
  );
}

export function insertAuditEvent(db, event) {
  execute(
    db,
    `INSERT OR REPLACE INTO audit_events (
      event_id,
      actor,
      action,
      input_refs,
      output_refs,
      confidence,
      previous_value,
      new_value,
      reason,
      source_hashes
    ) VALUES (
      :eventId,
      :actor,
      :action,
      :inputRefs,
      :outputRefs,
      :confidence,
      :previousValue,
      :newValue,
      :reason,
      :sourceHashes
    )`,
    {
      previousValue: "",
      newValue: "",
      ...event,
    }
  );
}

export function insertGroundingRules(db, rules) {
  for (const rule of rules) {
    execute(
      db,
      `INSERT OR REPLACE INTO grounding_rules (
        grounding_id,
        tax_year,
        rule_area,
        source_doc,
        doc_version_date,
        source_url,
        source_excerpt_summary,
        allowed_agent_actions,
        review_required_when,
        freshness_status,
        last_checked_at
      ) VALUES (
        :groundingId,
        :taxYear,
        :ruleArea,
        :sourceDoc,
        :docVersionDate,
        :sourceUrl,
        :sourceExcerptSummary,
        :allowedAgentActions,
        :reviewRequiredWhen,
        :freshnessStatus,
        :lastCheckedAt
      )`,
      {
        ...rule,
        allowedAgentActions: serializeList(rule.allowedAgentActions),
      }
    );
  }
}

export function recordPackageRun(db, runRecord) {
  execute(
    db,
    `INSERT OR REPLACE INTO package_runs (
      package_run_id,
      tax_year,
      status,
      source_hashes,
      grounding_versions,
      validation_summary,
      workbook_path,
      pdf_path,
      zip_manifest_path
    ) VALUES (
      :packageRunId,
      :taxYear,
      :status,
      :sourceHashes,
      :groundingVersions,
      :validationSummary,
      :workbookPath,
      :pdfPath,
      :zipManifestPath
    )`,
    {
      pdfPath: "",
      zipManifestPath: "",
      ...runRecord,
    }
  );
}

export function insertEvidenceLink(db, link) {
  execute(
    db,
    `INSERT OR REPLACE INTO evidence_links (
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
      :evidenceId,
      :txId,
      :incomeId,
      :sourceDocId,
      :evidenceType,
      :matchMethod,
      :matchConfidence,
      :requiredFieldsPresent,
      :missingFields,
      :duplicateRisk
    )`,
    {
      ...link,
      txId: link.txId ?? null,
      incomeId: link.incomeId ?? null,
      requiredFieldsPresent: serializeList(link.requiredFieldsPresent),
      missingFields: serializeList(link.missingFields),
      duplicateRisk: link.duplicateRisk ? 1 : 0,
    }
  );
}

export function insertUserAnswer(db, answer) {
  execute(
    db,
    `INSERT OR REPLACE INTO user_answers (
      answer_id,
      review_id,
      answer_text,
      answered_by,
      answered_at,
      applies_to
    ) VALUES (
      :answerId,
      :reviewId,
      :answerText,
      :answeredBy,
      COALESCE(:answeredAt, CURRENT_TIMESTAMP),
      :appliesTo
    )`,
    {
      answeredAt: null,
      appliesTo: "",
      ...answer,
    }
  );
}

export function insertValidationResult(db, result) {
  execute(
    db,
    `INSERT OR REPLACE INTO validation_results (
      validation_id,
      package_run_id,
      severity,
      code,
      message,
      object_type,
      object_id
    ) VALUES (
      :validationId,
      :packageRunId,
      :severity,
      :code,
      :message,
      :objectType,
      :objectId
    )`,
    {
      objectType: "",
      objectId: "",
      ...result,
    }
  );
}

export function insertVarianceItem(db, item) {
  execute(
    db,
    `INSERT OR REPLACE INTO variance_items (
      variance_id,
      package_run_id,
      check_name,
      source_a,
      source_b,
      amount,
      status,
      owner,
      resolution
    ) VALUES (
      :varianceId,
      :packageRunId,
      :checkName,
      :sourceA,
      :sourceB,
      :amount,
      :status,
      :owner,
      :resolution
    )`,
    {
      resolution: "",
      ...item,
    }
  );
}

export function listSourceDocuments(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      "SELECT * FROM source_documents WHERE tax_year = :taxYear ORDER BY source_id",
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM source_documents ORDER BY source_id");
}

export function listTransactions(db, options = {}) {
  const where = hasTaxYear(options) ? "WHERE s.tax_year = :taxYear" : "";
  return all(
    db,
    `SELECT
      t.*,
      s.tax_year AS tax_year,
      c.prelim_category,
      c.schedule_c_line_staging,
      c.business_use_pct,
      c.deductible_staging_amount,
      c.personal_amount,
      c.grounding_id,
      c.confidence AS classification_confidence,
      c.review_status,
      c.review_reason
    FROM ledger_transactions AS t
    JOIN source_documents AS s ON s.source_id = t.source_id
    LEFT JOIN expense_classifications AS c ON c.tx_id = t.tx_id
    ${where}
    ORDER BY t.transaction_date, t.tx_id`,
    hasTaxYear(options) ? { taxYear: options.taxYear } : undefined
  );
}

export function listClassificationProposals(db) {
  return all(db, "SELECT * FROM classification_proposals ORDER BY batch_id, tx_id");
}

export function listIncomeItems(db, options = {}) {
  const where = hasTaxYear(options) ? "WHERE s.tax_year = :taxYear" : "";
  return all(
    db,
    `SELECT i.*, s.tax_year AS tax_year
    FROM income_items AS i
    JOIN source_documents AS s ON s.source_id = i.source_id
    ${where}
    ORDER BY i.income_id`,
    hasTaxYear(options) ? { taxYear: options.taxYear } : undefined
  );
}

export function listReviewItems(db) {
  return all(db, "SELECT * FROM review_items ORDER BY severity, review_id");
}

export function listGroundingRules(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      `SELECT * FROM grounding_rules
      WHERE tax_year = :taxYear
      ORDER BY rule_area, grounding_id`,
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM grounding_rules ORDER BY rule_area, grounding_id");
}

export function listAuditEvents(db) {
  return all(db, "SELECT * FROM audit_events ORDER BY timestamp, event_id");
}

export function listEvidenceLinks(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      `SELECT e.*
      FROM evidence_links AS e
      JOIN source_documents AS s ON s.source_id = e.source_doc_id
      WHERE s.tax_year = :taxYear
      ORDER BY e.evidence_id`,
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM evidence_links ORDER BY evidence_id");
}

export function listUserAnswers(db) {
  return all(db, "SELECT * FROM user_answers ORDER BY answered_at, answer_id");
}

export function listPackageRuns(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      "SELECT * FROM package_runs WHERE tax_year = :taxYear ORDER BY created_at, package_run_id",
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM package_runs ORDER BY created_at, package_run_id");
}

export function listValidationResults(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      `SELECT v.*
      FROM validation_results AS v
      JOIN package_runs AS p ON p.package_run_id = v.package_run_id
      WHERE p.tax_year = :taxYear
      ORDER BY v.severity, v.validation_id`,
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM validation_results ORDER BY severity, validation_id");
}

export function listVarianceItems(db, options = {}) {
  if (hasTaxYear(options)) {
    return all(
      db,
      `SELECT v.*
      FROM variance_items AS v
      JOIN package_runs AS p ON p.package_run_id = v.package_run_id
      WHERE p.tax_year = :taxYear
      ORDER BY v.variance_id`,
      { taxYear: options.taxYear }
    );
  }

  return all(db, "SELECT * FROM variance_items ORDER BY variance_id");
}
