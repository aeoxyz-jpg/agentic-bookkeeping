import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createId } from "./bookkeeping-schema.mjs";
import {
  CLASSIFICATION_LIMITS,
  resolveClassificationProject,
  validateClassificationOutputTarget,
  atomicWriteClassificationFile,
} from "./classification-tasks.mjs";
import { reconstructIncomeClassificationTasks } from "./income-classification-tasks.mjs";
import {
  INCOME_CATEGORIES,
  INCOME_SCHEDULE_LINE,
  INCOME_INCLUSION,
  expectedGroundingForIncomeCategory,
  isValidRefundTarget,
} from "./classification-taxonomy.mjs";
import { object, exactFields, scanForbidden, readJsonl } from "./proposal-jsonl.mjs";
import { insertAuditEvent, insertIncomeClassification, insertReviewItem } from "./sqlite-store.mjs";

const BATCH_FIELDS = new Set(["batch_id", "task_digest", "model_context", "proposals"]);
const CONTEXT_FIELDS = new Set(["prompt_version", "taxonomy_version"]);
const INCOME_PROPOSAL_FIELDS = new Set([
  "tx_id", "proposed_income_category", "confidence", "grounding_id",
  "reason", "needs_user_question", "question", "nets_against_category",
]);

// Statuses that the importer is allowed to overwrite (machine-generated).
const MACHINE_REVIEW_STATUSES = new Set(["Needs review"]);

function buildBatches(db, context) {
  const tasks = reconstructIncomeClassificationTasks(db, context);
  const batches = new Map();
  for (const task of tasks) {
    batches.set(task.batch_id, {
      task,
      members: new Set(task.transactions.map((tx) => tx.tx_id)),
    });
  }
  return batches;
}

function validateIncomeProposals(lines, batches, context, db, errors) {
  const { taxYear } = context;
  const seenTx = new Set();
  const prepared = [];

  const declared = lines.reduce(
    (n, line) => n + (Array.isArray(line?.proposals) ? line.proposals.length : 0),
    0
  );
  if (declared > CLASSIFICATION_LIMITS.maxProposals) {
    errors.push("income proposal count exceeds limit");
    return prepared;
  }

  for (const [index, line] of lines.entries()) {
    const label = `income proposal line ${index + 1}`;
    scanForbidden(line, label, errors);
    if (!exactFields(line, BATCH_FIELDS, label, errors)) continue;

    const batch = batches.get(line.batch_id);
    if (!batch) { errors.push(`unknown income batch_id ${line.batch_id}`); continue; }
    if (line.task_digest !== batch.task.task_digest) {
      errors.push(`${label} task_digest does not match generated income task`);
    }

    exactFields(line.model_context, CONTEXT_FIELDS, `${label}.model_context`, errors);

    if (!Array.isArray(line.proposals)) {
      errors.push(`${label}.proposals must be an array`);
      continue;
    }

    for (const [pIndex, proposal] of line.proposals.entries()) {
      const pLabel = `${label}.proposals[${pIndex}]`;
      if (!exactFields(proposal, INCOME_PROPOSAL_FIELDS, pLabel, errors)) continue;

      const txId = proposal.tx_id;
      if (typeof txId !== "string" || !txId) {
        errors.push(`${pLabel}.tx_id must be non-empty`);
        continue;
      }

      if (seenTx.has(txId)) errors.push(`duplicate income proposal tx_id ${txId}`);
      seenTx.add(txId);

      if (!batch.members.has(txId)) {
        errors.push(`tx_id ${txId} does not belong to income batch ${line.batch_id}`);
      }

      const tx = db.prepare(`SELECT t.*, s.tax_year, s.hash AS source_hash
        FROM ledger_transactions t
        JOIN source_documents s ON s.source_id = t.source_id
        WHERE t.tx_id = ?`).get(txId);

      if (!tx || tx.tax_year !== taxYear) {
        errors.push(`unknown or wrong-year income tx_id ${txId}`);
        continue;
      }
      if (tx.direction !== "inflow") {
        errors.push(`outflow tx_id ${txId} cannot receive an income proposal`);
      }
      if (!INCOME_CATEGORIES.includes(proposal.proposed_income_category)) {
        errors.push(`${pLabel} has invalid income category`);
      }
      const target = proposal.nets_against_category;
      if (typeof target !== "string") {
        errors.push(`${pLabel}.nets_against_category must be a string`);
      } else if (proposal.proposed_income_category === "Refund / reimbursement") {
        if (target !== "" && !isValidRefundTarget(target)) {
          errors.push(`${pLabel} has an invalid refund target ${target}`);
        }
      } else if (target !== "") {
        errors.push(`${pLabel} nets against an expense category but is not a refund`);
      }
      if (!Number.isFinite(proposal.confidence) || proposal.confidence < 0 || proposal.confidence > 1) {
        errors.push(`${pLabel} has invalid confidence`);
      }
      if (
        typeof proposal.reason !== "string" ||
        !proposal.reason.trim() ||
        proposal.reason.length > CLASSIFICATION_LIMITS.maxReasonLength
      ) {
        errors.push(`${pLabel} has invalid reason`);
      }
      if (typeof proposal.needs_user_question !== "boolean") {
        errors.push(`${pLabel}.needs_user_question must be boolean`);
      }
      if (
        typeof proposal.question !== "string" ||
        (proposal.needs_user_question && !proposal.question.trim()) ||
        (!proposal.needs_user_question && proposal.question !== "")
      ) {
        errors.push(`${pLabel} has incoherent question`);
      }

      const grounding = db.prepare(
        "SELECT * FROM grounding_rules WHERE grounding_id = ?"
      ).get(proposal.grounding_id);

      if (!grounding) {
        errors.push(`${pLabel} has unknown grounding_id`);
      } else {
        if (grounding.tax_year !== 0 && grounding.tax_year !== taxYear) {
          errors.push(`${pLabel} grounding year does not match ${taxYear}`);
        }
        if (
          typeof grounding.source_url !== "string" ||
          !grounding.source_url.startsWith("https://www.irs.gov/")
        ) {
          errors.push(`${pLabel} grounding must use an IRS URL`);
        }
        const selected = expectedGroundingForIncomeCategory(proposal.proposed_income_category, taxYear);
        if (!selected || grounding.rule_area !== selected.ruleArea) {
          errors.push(`${pLabel} grounding rule area does not match income category`);
        }
      }

      if (tx && batch.members.has(txId)) {
        prepared.push({ proposal, tx, grounding });
      }
    }
  }

  // Ensure every task member received a proposal.
  for (const [batchId, batch] of batches) {
    for (const txId of batch.members) {
      if (!seenTx.has(txId)) {
        errors.push(`missing income proposal for tx_id ${txId} in batch ${batchId}`);
      }
    }
  }

  return prepared;
}

async function writeValidation(context, result) {
  await atomicWriteClassificationFile(
    join(context.work, "income_classification_proposal_validation.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "income_classification_proposal_validation.json"
  );
}

export async function importIncomeClassificationProposals(db, { project, taxYear } = {}) {
  const context = await resolveClassificationProject(project, taxYear);
  const errors = [];

  const lines = await readJsonl(
    join(context.work, "income_classification_proposals.jsonl"),
    "income_classification_proposals.jsonl",
    errors
  );
  const batches = buildBatches(db, context);
  const prepared = validateIncomeProposals(lines, batches, context, db, errors);

  if (errors.length > 0) {
    await writeValidation(context, { status: "failed", taxYear: context.taxYear, errors });
    throw new Error(`Income classification proposal validation failed: ${errors.join("; ")}`);
  }

  const validationPath = join(context.work, "income_classification_proposal_validation.json");
  await validateClassificationOutputTarget(validationPath, "income_classification_proposal_validation.json");

  const outerTransaction = db.isTransaction;
  const savepoint = `income_proposals_${randomUUID().replaceAll("-", "")}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  let writtenCount = 0;

  try {
    for (const { proposal, tx } of prepared) {
      const category = proposal.proposed_income_category;
      const existing = db.prepare(
        "SELECT review_status FROM income_classifications WHERE tx_id = ?"
      ).get(tx.tx_id);

      // Preserve human-accepted or otherwise non-machine classifications.
      if (existing && !MACHINE_REVIEW_STATUSES.has(existing.review_status)) continue;

      insertIncomeClassification(db, {
        txId: tx.tx_id,
        incomeCategory: category,
        scheduleCLineStaging: INCOME_SCHEDULE_LINE[category],
        includedInIncome: INCOME_INCLUSION[category] ? 1 : 0,
        groundingId: proposal.grounding_id,
        confidence: proposal.confidence,
        reviewStatus: "Needs review",
        reviewReason: "Inflow classified as income; preliminary, pending CPA review.",
        netsAgainstCategory: category === "Refund / reimbursement" ? (proposal.nets_against_category || "") : "",
      });

      insertAuditEvent(db, {
        eventId: createId("audit", ["income_classification", tx.tx_id]),
        actor: "codex",
        action: "classify-income-inflow",
        inputRefs: tx.tx_id,
        outputRefs: tx.tx_id,
        confidence: proposal.confidence,
        previousValue: existing ? existing.review_status : "",
        newValue: category,
        reason: proposal.reason,
        sourceHashes: tx.source_hash,
      });

      writtenCount += 1;
    }

    // Over-netting: any target category whose refunds exceed its outflow deductible gets a CPA review flag
    // (flag, do not block — preliminary subtotals may net negative across periods).
    const refundTotals = db.prepare(`SELECT ic.nets_against_category AS target, SUM(t.amount) AS refunds
      FROM income_classifications ic
      JOIN ledger_transactions t ON t.tx_id = ic.tx_id
      JOIN source_documents s ON s.source_id = t.source_id
      WHERE s.tax_year = ? AND ic.nets_against_category <> ''
      GROUP BY ic.nets_against_category`).all(context.taxYear);
    for (const { target, refunds } of refundTotals) {
      const grossRow = db.prepare(`SELECT COALESCE(SUM(c.deductible_staging_amount), 0) AS gross
        FROM expense_classifications c
        JOIN ledger_transactions t ON t.tx_id = c.tx_id
        JOIN source_documents s ON s.source_id = t.source_id
        WHERE s.tax_year = ? AND t.direction = 'outflow' AND c.prelim_category = ?`).get(context.taxYear, target);
      if (Number(refunds) - Number(grossRow.gross) > 1e-9) {
        insertReviewItem(db, {
          reviewId: createId("review", ["refund-over-netting", target]),
          objectType: "expense_category", objectId: target,
          severity: "cpa-review", owner: "cpa",
          question: `Refunds netted against ${target} exceed its preliminary deductible.`,
          reason: `Refund netting for ${target} (${Number(refunds).toFixed(2)}) exceeds its outflow deductible (${Number(grossRow.gross).toFixed(2)}); verify category assignment or cross-period timing.`,
          groundingId: "irs_recordkeeping_page", status: "open",
        });
      }
    }

    await writeValidation(context, {
      status: outerTransaction ? "pending_outer_transaction" : "passed",
      taxYear: context.taxYear,
      proposalCount: prepared.length,
      writtenCount,
    });

    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return {
      status: "passed",
      taxYear: context.taxYear,
      proposalCount: prepared.length,
      writtenCount,
    };
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Ignore cleanup errors (e.g. if parent transaction already failed).
    }
    await writeValidation(context, {
      status: "failed",
      taxYear: context.taxYear,
      errors: [error.message],
    }).catch(() => {});
    throw error;
  }
}
