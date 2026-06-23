import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { classifyReviewRisk, createId, scheduleLineForCategory } from "./bookkeeping-schema.mjs";
import { object, exactFields, scanForbidden, readJsonl } from "./proposal-jsonl.mjs";
import { CLASSIFICATION_SCHEDULE_LINE, expectedGroundingForCategory } from "./classification-taxonomy.mjs";
import { groundingForCategory } from "./irs-grounding.mjs";
import {
  atomicWriteClassificationFile,
  CLASSIFICATION_CATEGORIES,
  CLASSIFICATION_LIMITS,
  CLASSIFICATION_TAXONOMY_VERSION,
  classificationBatchId,
  classificationGroundingContext,
  classificationGroupKey,
  classificationTaskDigest,
  resolveClassificationProject,
  validateClassificationOutputTarget,
} from "./classification-tasks.mjs";
import {
  insertAuditEvent,
  insertClassificationProposal,
  insertExpenseClassification,
  insertReviewItem,
} from "./sqlite-store.mjs";

const BATCH_FIELDS = new Set(["batch_id", "task_digest", "model_context", "proposals"]);
const CONTEXT_FIELDS = new Set(["prompt_version", "taxonomy_version"]);
const PROPOSAL_FIELDS = new Set([
  "tx_id", "proposed_category", "proposed_business_use_pct", "confidence",
  "grounding_id", "reason", "needs_user_question", "question",
]);
const TASK_FIELDS = new Set([
  "batch_id", "task_digest", "tax_year", "industry_profile", "taxonomy_version", "transactions",
  "allowed_categories", "grounding_options", "control",
]);
const TASK_TRANSACTION_FIELDS = new Set(["tx_id", "date", "merchant", "amount", "account", "memo", "direction"]);
const CONTROL_FIELDS = new Set(["auto_accept_threshold", "confidence_threshold"]);
const RISK_CATEGORY = Object.freeze({
  Meals: "Business meals", "Car and truck": "Auto expense",
  "Assets/equipment review": "Equipment", "Home office worksheet": "Home office",
  "Personal/non-deductible": "Personal", "Office/software": "Software subscriptions",
  Supplies: "Office supplies", Insurance: "Accounting software",
  "Legal and professional services": "Accounting software",
  "Dues and licenses": "Accounting software",
});
const ALWAYS_REVIEW = new Set([
  "Meals", "Travel", "Car and truck", "Home office worksheet",
  "Assets/equipment review", "Contract labor", "Commissions and fees",
  "Personal/non-deductible", "Other / CPA classify",
  "Owner draw (non-deductible)", "Personal", "Personal (non-deductible)",
  "Other",
]);
const FRESH_GROUNDING_STATUSES = new Set(["checked", "current", "fresh"]);
const SAFE_SOURCE_STATUSES = new Set(["loaded", "verified"]);
const SENSITIVE_SEMANTICS = /\b(?:personal|cash|atm|withdrawal|transfer|venmo|paypal|cash\s*app|zelle|gift)\b/i;

function validateTasks(tasks, context, db, errors) {
  const taxYear = context.taxYear;
  const batches = new Map();
  const allTx = new Set();
  const groundingContext = classificationGroundingContext(db, taxYear);
  const expectedGrounding = groundingContext.map((rule) => rule.grounding_id);
  const expectedControl = {
    auto_accept_threshold: context.autoAcceptThreshold,
    confidence_threshold: 0.9,
  };
  for (const [index, task] of tasks.entries()) {
    const label = `task line ${index + 1}`;
    if (!exactFields(task, TASK_FIELDS, label, errors) || typeof task.batch_id !== "string" || !task.batch_id || !Array.isArray(task.transactions)) {
      errors.push(`${label} is malformed`);
      continue;
    }
    if (batches.has(task.batch_id)) errors.push(`duplicate task batch_id ${task.batch_id}`);
    if (typeof task.task_digest !== "string" || !/^[a-f0-9]{64}$/.test(task.task_digest)) errors.push(`${label} task_digest is invalid`);
    if (task.tax_year !== taxYear) errors.push(`${label} tax year does not match ${taxYear}`);
    if (task.industry_profile !== context.industryProfile) errors.push(`${label} industry profile does not match validated profile`);
    if (task.taxonomy_version !== CLASSIFICATION_TAXONOMY_VERSION) errors.push(`${label} taxonomy version is invalid`);
    if (JSON.stringify(task.allowed_categories) !== JSON.stringify(CLASSIFICATION_CATEGORIES)) errors.push(`${label} allowed categories are invalid`);
    if (JSON.stringify(task.grounding_options) !== JSON.stringify(expectedGrounding)) errors.push(`${label} grounding options are invalid`);
    exactFields(task.control, CONTROL_FIELDS, `${label}.control`, errors);
    if (JSON.stringify(task.control) !== JSON.stringify(expectedControl)) errors.push(`${label} control metadata is invalid`);
    const members = new Set();
    const storedFacts = [];
    for (const tx of task.transactions) {
      if (!exactFields(tx, TASK_TRANSACTION_FIELDS, `${label}.transaction`, errors) || typeof tx.tx_id !== "string" || !tx.tx_id) {
        errors.push(`${label} contains malformed transaction`);
        continue;
      }
      if (members.has(tx.tx_id) || allTx.has(tx.tx_id)) errors.push(`duplicate task tx_id ${tx.tx_id}`);
      members.add(tx.tx_id);
      allTx.add(tx.tx_id);
      const stored = db.prepare(`SELECT t.*, s.tax_year, s.hash AS source_hash, c.review_status FROM ledger_transactions t
        JOIN source_documents s ON s.source_id = t.source_id
        LEFT JOIN expense_classifications c ON c.tx_id = t.tx_id WHERE t.tx_id = ?`).get(tx.tx_id);
      if (!stored || stored.tax_year !== taxYear) errors.push(`task tx_id ${tx.tx_id} does not exist for tax year ${taxYear}`);
      else {
        if (stored.direction !== "outflow") errors.push(`task tx_id ${tx.tx_id} is not an outflow`);
        for (const [taskField, storedField] of [["date", "transaction_date"], ["merchant", "payee"], ["amount", "amount"], ["account", "account"], ["memo", "memo"], ["direction", "direction"]]) {
          if (tx[taskField] !== stored[storedField]) errors.push(`${label} task ${taskField} does not match SQLite source context for ${tx.tx_id}`);
        }
        storedFacts.push(stored);
      }
    }
    if (storedFacts.length === task.transactions.length && storedFacts.length > 0) {
      const key = classificationGroupKey(storedFacts[0]);
      if (storedFacts.some((stored) => classificationGroupKey(stored) !== key)) errors.push(`${label} combines transactions from different grouping keys`);
      if (task.batch_id !== classificationBatchId(taxYear, storedFacts[0], key)) errors.push(`${label} batch_id does not match current SQLite grouping`);
      const digestContext = {
        industryProfile: context.industryProfile,
        taxonomyVersion: CLASSIFICATION_TAXONOMY_VERSION,
        allowedCategories: CLASSIFICATION_CATEGORIES,
        groundingOptions: groundingContext,
        control: expectedControl,
      };
      if (task.task_digest !== classificationTaskDigest(taxYear, key, storedFacts, digestContext)) errors.push(`${label} task_digest does not match current SQLite facts, source hashes, or task controls`);
    }
    batches.set(task.batch_id, { task, members });
  }
  const expectedTransactions = db.prepare(`SELECT t.tx_id FROM ledger_transactions t
    JOIN source_documents s ON s.source_id = t.source_id
    LEFT JOIN expense_classifications c ON c.tx_id = t.tx_id
    WHERE s.tax_year = ? AND t.direction = 'outflow' AND COALESCE(c.review_status, '') <> 'Accepted'`).all(taxYear);
  for (const { tx_id: txId } of expectedTransactions) if (!allTx.has(txId)) errors.push(`task file is missing eligible tx_id ${txId}`);
  return batches;
}

function validateProposals(lines, batches, taxYear, db, errors) {
  const prepared = [];
  const seenBatches = new Set();
  const seenTx = new Set();
  let proposalCount = 0;
  const declaredProposalCount = lines.reduce(
    (count, line) => count + (Array.isArray(line?.proposals) ? line.proposals.length : 0),
    0
  );
  if (declaredProposalCount > CLASSIFICATION_LIMITS.maxProposals) {
    errors.push("proposal count exceeds limit");
    return prepared;
  }
  for (const [index, line] of lines.entries()) {
    const label = `proposal line ${index + 1}`;
    scanForbidden(line, label, errors);
    if (!exactFields(line, BATCH_FIELDS, label, errors)) continue;
    if (typeof line.batch_id !== "string" || !line.batch_id) errors.push(`${label} batch_id must be non-empty`);
    if (typeof line.task_digest !== "string" || !/^[a-f0-9]{64}$/.test(line.task_digest)) errors.push(`${label} task_digest must be a SHA-256 digest`);
    if (seenBatches.has(line.batch_id)) errors.push(`duplicate proposal batch_id ${line.batch_id}`);
    seenBatches.add(line.batch_id);
    const batch = batches.get(line.batch_id);
    exactFields(line.model_context, CONTEXT_FIELDS, `${label}.model_context`, errors);
    if (object(line.model_context)) {
      for (const field of CONTEXT_FIELDS) if (typeof line.model_context[field] !== "string" || !line.model_context[field].trim()) errors.push(`${label}.model_context.${field} must be non-empty`);
      if (batch && line.model_context.taxonomy_version !== batch.task.taxonomy_version) errors.push(`${label}.model_context.taxonomy_version does not match generated task`);
    }
    if (!Array.isArray(line.proposals)) {
      errors.push(`${label}.proposals must be an array`);
      continue;
    }
    if (!batch) errors.push(`unknown batch_id ${line.batch_id}`);
    else if (line.task_digest !== batch.task.task_digest) errors.push(`${label} task_digest does not match generated task`);
    for (const [proposalIndex, proposal] of line.proposals.entries()) {
      proposalCount += 1;
      const proposalLabel = `${label}.proposals[${proposalIndex}]`;
      if (!exactFields(proposal, PROPOSAL_FIELDS, proposalLabel, errors)) continue;
      const txId = proposal.tx_id;
      if (typeof txId !== "string" || !txId) errors.push(`${proposalLabel}.tx_id must be non-empty`);
      if (seenTx.has(txId)) errors.push(`duplicate proposal tx_id ${txId}`);
      seenTx.add(txId);
      const tx = db.prepare(`SELECT t.*, s.tax_year, s.hash AS source_hash,
        s.extraction_status AS source_extraction_status,
        c.review_status AS existing_review_status FROM ledger_transactions t
        JOIN source_documents s ON s.source_id = t.source_id
        LEFT JOIN expense_classifications c ON c.tx_id = t.tx_id WHERE t.tx_id = ?`).get(txId);
      if (!tx || tx.tax_year !== taxYear) errors.push(`unknown or wrong-year tx_id ${txId}`);
      else if (tx.direction !== "outflow") errors.push(`inflow tx_id ${txId} cannot receive an expense proposal`);
      else if (tx.existing_review_status === "Accepted" &&
        !db.prepare("SELECT proposal_id FROM classification_proposals WHERE tx_id = ?").get(txId)) {
        errors.push(`task tx_id ${txId} already has an Accepted classification`);
      }
      if (batch && !batch.members.has(txId)) errors.push(`tx_id ${txId} does not belong to batch ${line.batch_id}`);
      if (!CLASSIFICATION_CATEGORIES.includes(proposal.proposed_category)) errors.push(`${proposalLabel} has invalid category`);
      if (!Number.isFinite(proposal.proposed_business_use_pct) || proposal.proposed_business_use_pct < 0 || proposal.proposed_business_use_pct > 100) errors.push(`${proposalLabel} has invalid business-use percentage`);
      if (!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1) errors.push(`${proposalLabel} has invalid confidence`);
      if (typeof proposal.reason !== "string" || !proposal.reason.trim() || proposal.reason.length > CLASSIFICATION_LIMITS.maxReasonLength) errors.push(`${proposalLabel} has invalid reason`);
      if (typeof proposal.needs_user_question !== "boolean") errors.push(`${proposalLabel}.needs_user_question must be boolean`);
      if (typeof proposal.question !== "string" || (proposal.needs_user_question && !proposal.question.trim()) || (!proposal.needs_user_question && proposal.question !== "")) errors.push(`${proposalLabel} has incoherent question`);
      const grounding = db.prepare("SELECT * FROM grounding_rules WHERE grounding_id = ?").get(proposal.grounding_id);
      if (!grounding) errors.push(`${proposalLabel} has unknown grounding_id`);
      else {
        if (grounding.tax_year !== 0 && grounding.tax_year !== taxYear) errors.push(`${proposalLabel} grounding year does not match ${taxYear}`);
        if (typeof grounding.source_url !== "string" || !grounding.source_url.startsWith("https://www.irs.gov/")) errors.push(`${proposalLabel} grounding must use an IRS URL`);
        const selected = expectedGroundingForCategory(proposal.proposed_category, taxYear);
        if (!selected || grounding.rule_area !== selected.ruleArea) errors.push(`${proposalLabel} grounding rule area does not match category`);
      }
      if (tx && batch?.members.has(txId)) prepared.push({ batch: line, proposal, tx, grounding });
    }
  }
  for (const [batchId, batch] of batches) {
    if (!seenBatches.has(batchId)) errors.push(`missing proposal batch ${batchId}`);
    for (const txId of batch.members) if (!seenTx.has(txId)) errors.push(`missing proposal for tx_id ${txId}`);
  }
  return prepared;
}

function sameStoredProposal(stored, item) {
  const proposal = item.proposal;
  return stored.batch_id === item.batch.batch_id && stored.proposed_category === proposal.proposed_category &&
    stored.task_digest === item.batch.task_digest &&
    stored.proposed_business_use_pct === proposal.proposed_business_use_pct && stored.confidence === proposal.confidence &&
    stored.grounding_id === proposal.grounding_id && stored.reason === proposal.reason &&
    stored.needs_user_question === (proposal.needs_user_question ? 1 : 0) && stored.question === proposal.question &&
    stored.model_context === JSON.stringify(item.batch.model_context);
}

function gateDecision(db, item, threshold) {
  const { proposal, tx, grounding } = item;
  const risk = classifyReviewRisk({
    taxCategory: RISK_CATEGORY[proposal.proposed_category] ?? proposal.proposed_category,
    businessUsePct: proposal.proposed_business_use_pct,
    amount: tx.amount,
  });
  const reasons = [];
  // SYSTEM POLICY (not an IRS rule): proposal confidence cutoff; see references/policy-thresholds.md.
  if (proposal.confidence < 0.9) reasons.push("Confidence is below the 0.90 auto-accept threshold.");
  if (proposal.proposed_business_use_pct !== 100) reasons.push("Business-use percentage is not 100%.");
  if (Math.abs(tx.amount) >= threshold) reasons.push(`Source amount is at or above the ${threshold} auto-accept threshold.`);
  if (ALWAYS_REVIEW.has(proposal.proposed_category)) reasons.push(`${proposal.proposed_category} requires review.`);
  if (risk.requiresReview) reasons.push(risk.reason);
  if (!grounding || !FRESH_GROUNDING_STATUSES.has(String(grounding.freshness_status).toLowerCase())) reasons.push("Persisted grounding is stale or not fresh.");
  if (proposal.needs_user_question) reasons.push("A user question must be answered.");
  if (SENSITIVE_SEMANTICS.test(`${tx.payee} ${tx.memo}`)) reasons.push("Merchant or memo has personal, cash, ATM, withdrawal, transfer, payment-app, or gift semantics.");
  if (tx.duplicate_group_id) reasons.push("Transaction belongs to a possible duplicate group.");
  if (tx.extraction_confidence < 1) reasons.push("Transaction extraction confidence is below 1.0.");
  if (!SAFE_SOURCE_STATUSES.has(String(tx.source_extraction_status).toLowerCase())) reasons.push("Source extraction status is not loaded or verified.");
  const validationBlocker = db.prepare(`SELECT 1 FROM validation_results v
    JOIN package_runs p ON p.package_run_id = v.package_run_id
    WHERE p.tax_year = ? AND lower(v.severity) IN ('blocker', 'hard-blocker', 'error', 'fatal')
    LIMIT 1`).get(tx.tax_year);
  if (validationBlocker) reasons.push("A tax-year validation hard blocker remains open.");
  const reconciliationBlocker = db.prepare(`SELECT 1 FROM variance_items v
    JOIN package_runs p ON p.package_run_id = v.package_run_id
    WHERE p.tax_year = ? AND lower(v.status) IN ('open', 'blocked', 'hard-blocker', 'unresolved', 'failed')
    LIMIT 1`).get(tx.tax_year);
  if (reconciliationBlocker) reasons.push("A tax-year reconciliation blocker remains unresolved.");
  const openReview = db.prepare("SELECT reason FROM review_items WHERE object_id = ? AND status = 'open'").get(tx.tx_id);
  if (openReview) reasons.push(`An open review item remains: ${openReview.reason}`);
  const evidence = db.prepare(`SELECT missing_fields, duplicate_risk, match_confidence FROM evidence_links WHERE tx_id = ?`).all(tx.tx_id);
  if (evidence.some((row) => row.duplicate_risk || row.match_confidence < 1 || (row.missing_fields && row.missing_fields !== "[]"))) reasons.push("Receipt or evidence remains unresolved.");
  if (!classificationCanBeOverwritten(db, tx)) reasons.push("Existing classification lacks untouched deterministic system-import provenance and was preserved.");
  return { accepted: reasons.length === 0, reason: reasons.join("; "), owner: risk.owner };
}

function classificationCanBeOverwritten(db, tx) {
  const classification = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get(tx.tx_id);
  if (!classification) return true;
  if (classification.review_status === "Accepted") return false;
  const systemImport = db.prepare(`SELECT new_value FROM audit_events
    WHERE actor = 'system' AND action = 'import-structured-transaction'
      AND output_refs = ? LIMIT 1`).get(tx.tx_id);
  if (!systemImport) return false;
  const userAnswer = db.prepare(`SELECT 1 FROM user_answers a
    JOIN review_items r ON r.review_id = a.review_id WHERE r.object_id = ? LIMIT 1`).get(tx.tx_id);
  if (userAnswer) return false;
  const resolvedReview = db.prepare(`SELECT 1 FROM review_items
    WHERE object_id = ? AND status <> 'open' LIMIT 1`).get(tx.tx_id);
  if (resolvedReview) return false;
  const authoredAudit = db.prepare(`SELECT 1 FROM audit_events
    WHERE action LIKE '%classification%' AND actor NOT IN ('system', 'codex')
      AND (input_refs LIKE ? OR output_refs LIKE ?) LIMIT 1`).get(`%${tx.tx_id}%`, `%${tx.tx_id}%`);
  if (authoredAudit) return false;
  const expectedDeductible = tx.amount * (classification.business_use_pct / 100);
  const expectedGrounding = groundingForCategory(classification.prelim_category, tx.tax_year);
  const expectedConfidence = classification.review_status === "Ready" ? 0.95 : 0.75;
  return ["Ready", "Needs review"].includes(classification.review_status) &&
    systemImport.new_value === classification.prelim_category &&
    classification.schedule_c_line_staging === scheduleLineForCategory(classification.prelim_category) &&
    classification.rule_id === createId("rule", [classification.prelim_category]) &&
    classification.grounding_id === expectedGrounding?.groundingId &&
    Math.abs(classification.confidence - expectedConfidence) < 1e-9 &&
    Math.abs(classification.deductible_staging_amount - expectedDeductible) < 1e-7 &&
    Math.abs(classification.personal_amount - (tx.amount - expectedDeductible)) < 1e-7;
}

async function writeValidation(context, result) {
  await atomicWriteClassificationFile(
    join(context.work, "classification_proposal_validation.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "classification_proposal_validation.json"
  );
}

export async function importClassificationProposals(db, { project, taxYear } = {}) {
  const context = await resolveClassificationProject(project, taxYear);
  const errors = [];
  const tasks = await readJsonl(join(context.work, "classification_tasks.jsonl"), "classification_tasks.jsonl", errors);
  const lines = await readJsonl(join(context.work, "classification_proposals.jsonl"), "classification_proposals.jsonl", errors);
  const declaredProposalCount = lines.reduce(
    (count, line) => count + (Array.isArray(line?.proposals) ? line.proposals.length : 0),
    0
  );
  if (declaredProposalCount > CLASSIFICATION_LIMITS.maxProposals) {
    errors.push("proposal count exceeds limit");
    await writeValidation(context, { status: "failed", taxYear: context.taxYear, errors });
    throw new Error(`Classification proposal validation failed: ${errors.join("; ")}`);
  }
  const batches = validateTasks(tasks, context, db, errors);
  const prepared = validateProposals(lines, batches, context.taxYear, db, errors);
  for (const item of prepared) {
    const existing = db.prepare("SELECT * FROM classification_proposals WHERE tx_id = ?").get(item.tx.tx_id);
    if (existing && !sameStoredProposal(existing, item)) errors.push(`conflicting immutable proposal for tx_id ${item.tx.tx_id}`);
  }
  if (errors.length > 0) {
    await writeValidation(context, { status: "failed", taxYear: context.taxYear, errors });
    throw new Error(`Classification proposal validation failed: ${errors.join("; ")}`);
  }

  const decisions = prepared.map((item) => ({ ...item, decision: gateDecision(db, item, context.autoAcceptThreshold) }));
  const validationPath = join(context.work, "classification_proposal_validation.json");
  await validateClassificationOutputTarget(validationPath, "classification_proposal_validation.json");
  const outerTransaction = db.isTransaction;
  const savepoint = `classification_proposals_${randomUUID().replaceAll("-", "")}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  let acceptedCount = 0;
  let reviewCount = 0;
  let finalArtifactWritten = false;
  try {
    for (const item of decisions) {
      const { proposal, tx, batch, decision } = item;
      const proposalId = createId("proposal", [batch.batch_id, tx.tx_id]);
      const existing = db.prepare("SELECT * FROM classification_proposals WHERE tx_id = ?").get(tx.tx_id);
      if (existing) {
        if (existing.status === "accepted") acceptedCount += 1;
        else reviewCount += 1;
        continue;
      }
      const status = decision.accepted ? "accepted" : "review-routed";
      insertClassificationProposal(db, {
        proposalId, batchId: batch.batch_id, taskDigest: batch.task_digest, txId: tx.tx_id,
        proposedCategory: proposal.proposed_category,
        proposedBusinessUsePct: proposal.proposed_business_use_pct,
        confidence: proposal.confidence, groundingId: proposal.grounding_id,
        reason: proposal.reason, needsUserQuestion: proposal.needs_user_question,
        question: proposal.question, status, modelContext: batch.model_context,
      });
      if (decision.accepted) {
        const existingClassification = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get(tx.tx_id);
        if (!existingClassification || existingClassification.review_status !== "Accepted") {
          insertExpenseClassification(db, {
            txId: tx.tx_id, prelimCategory: proposal.proposed_category,
            scheduleCLineStaging: CLASSIFICATION_SCHEDULE_LINE[proposal.proposed_category],
            businessUsePct: 100, deductibleStagingAmount: tx.amount, personalAmount: 0,
            ruleId: createId("rule", [proposal.proposed_category]), groundingId: proposal.grounding_id,
            confidence: proposal.confidence, reviewStatus: "Accepted", reviewReason: "",
          });
        }
        acceptedCount += 1;
      } else {
        const reviewId = createId("review", ["classification_proposal", tx.tx_id]);
        const existingReview = db.prepare("SELECT status FROM review_items WHERE review_id = ?").get(reviewId);
        if (!existingReview || existingReview.status === "open") {
          insertReviewItem(db, {
            reviewId, objectType: "classification_proposal", objectId: tx.tx_id,
            severity: decision.owner === "cpa" ? "cpa-review" : "warning",
            owner: decision.owner === "system" ? "user" : decision.owner,
            question: proposal.needs_user_question ? proposal.question : `Review proposed classification for ${tx.tx_id}.`,
            reason: decision.reason || "Proposal did not satisfy the conservative auto-accept controls.",
            groundingId: proposal.grounding_id, status: "open",
          });
        }
        // Preliminary subtotal: surface the agent's proposed category, but only overwrite the
        // import-time staging sentinel ("Other / CPA classify") — never clobber a human/drifted/
        // accepted classification. This is intentionally narrower than classificationCanBeOverwritten:
        // a source-provided category is preserved here (the agent confirms, not replaces, source facts).
        const existingClassification = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get(tx.tx_id);
        if (existingClassification && existingClassification.prelim_category === "Other / CPA classify"
            && existingClassification.review_status !== "Accepted"
            && proposal.proposed_category !== "Other / CPA classify") {
          const bu = proposal.proposed_business_use_pct;
          const deductible = Math.round(tx.amount * (bu / 100) * 100) / 100;
          insertExpenseClassification(db, {
            txId: tx.tx_id, prelimCategory: proposal.proposed_category,
            scheduleCLineStaging: CLASSIFICATION_SCHEDULE_LINE[proposal.proposed_category],
            businessUsePct: bu, deductibleStagingAmount: deductible,
            personalAmount: Math.round((tx.amount - deductible) * 100) / 100,
            ruleId: createId("rule", [proposal.proposed_category]), groundingId: proposal.grounding_id,
            confidence: proposal.confidence, reviewStatus: "Needs review", reviewReason: decision.reason || "",
          });
        }
        reviewCount += 1;
      }
      insertAuditEvent(db, {
        eventId: createId("audit", ["classification_proposal", proposalId]),
        actor: "codex", action: decision.accepted ? "accept-classification-proposal" : "route-classification-proposal-review",
        inputRefs: `${tx.tx_id}:${proposalId}`, outputRefs: `${tx.tx_id}:${proposalId}`,
        confidence: proposal.confidence, previousValue: "", newValue: proposal.proposed_category,
        reason: decision.accepted ? proposal.reason : decision.reason,
        sourceHashes: tx.source_hash,
      });
    }
    const status = outerTransaction ? "pending_outer_transaction" : "passed";
    const summary = { status, taxYear: context.taxYear, batchCount: lines.length, proposalCount: prepared.length, acceptedCount, reviewCount };
    const artifact = outerTransaction
      ? { ...summary, message: "Database changes remain inside a caller-owned transaction; final commit or rollback is caller-owned." }
      : summary;
    await writeValidation(context, artifact);
    finalArtifactWritten = true;
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return summary;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {}
    const recovery = finalArtifactWritten
      ? {
          status: "indeterminate",
          taxYear: context.taxYear,
          errors: [`SAVEPOINT release failed after the final validation artifact was written: ${error.message}`],
        }
      : { status: "failed", taxYear: context.taxYear, errors: [error.message] };
    try {
      await writeValidation(context, recovery);
    } catch {
      // Preserve the original database or artifact failure.
    }
    throw error;
  }
}
