import { join } from "node:path";
import {
  CLASSIFICATION_TAXONOMY_VERSION,
  atomicWriteClassificationFile,
  classificationBatchId,
  classificationGroundingContext,
  classificationGroupKey,
  classificationTaskDigest,
  resolveClassificationProject,
} from "./classification-tasks.mjs";
import { INCOME_CATEGORIES } from "./classification-taxonomy.mjs";

// Income batch ids are namespaced so an inflow and an outflow that share the same
// payee/account/month (and thus the same base group key) cannot collide across the
// two task files.
export function incomeClassificationBatchId(taxYear, transaction, groupKey = classificationGroupKey(transaction)) {
  return `inc_${classificationBatchId(taxYear, transaction, groupKey)}`;
}

export function reconstructIncomeClassificationTasks(db, context) {
  const transactions = db.prepare(`SELECT t.*, s.tax_year, s.hash AS source_hash, s.extraction_status,
      ic.review_status
    FROM ledger_transactions t
    JOIN source_documents s ON s.source_id = t.source_id
    LEFT JOIN income_classifications ic ON ic.tx_id = t.tx_id
    WHERE s.tax_year = ? ORDER BY t.transaction_date, t.tx_id`).all(context.taxYear)
    .filter((tx) => tx.direction === "inflow" && tx.review_status == null);

  const groups = new Map();
  for (const transaction of transactions) {
    const key = classificationGroupKey(transaction);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(transaction);
  }

  const groundingContext = classificationGroundingContext(db, context.taxYear);
  const groundingOptions = groundingContext.map((rule) => rule.grounding_id);
  const control = { auto_accept_threshold: context.autoAcceptThreshold, confidence_threshold: 0.9 };
  const digestContext = {
    industryProfile: context.industryProfile,
    taxonomyVersion: CLASSIFICATION_TAXONOMY_VERSION,
    allowedCategories: INCOME_CATEGORIES,
    groundingOptions: groundingContext,
    control,
  };

  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, rows]) => {
    rows.sort((left, right) =>
      left.transaction_date.localeCompare(right.transaction_date) || left.tx_id.localeCompare(right.tx_id)
    );
    const first = rows[0];
    return {
      batch_id: incomeClassificationBatchId(context.taxYear, first, key),
      task_digest: classificationTaskDigest(context.taxYear, key, rows, digestContext),
      tax_year: context.taxYear,
      industry_profile: context.industryProfile,
      taxonomy_version: CLASSIFICATION_TAXONOMY_VERSION,
      transactions: rows.map((tx) => ({
        tx_id: tx.tx_id,
        date: tx.transaction_date,
        merchant: tx.payee,
        amount: tx.amount,
        account: tx.account,
        memo: tx.memo,
        direction: tx.direction,
      })),
      allowed_categories: [...INCOME_CATEGORIES],
      grounding_options: groundingOptions,
      control,
    };
  });
}

export async function generateIncomeClassificationTasks(db, { project, taxYear } = {}) {
  const context = await resolveClassificationProject(project, taxYear);
  const tasks = reconstructIncomeClassificationTasks(db, context);
  const contents = tasks.length === 0 ? "" : `${tasks.map((task) => JSON.stringify(task)).join("\n")}\n`;
  await atomicWriteClassificationFile(
    join(context.work, "income_classification_tasks.jsonl"),
    contents,
    "income_classification_tasks.jsonl"
  );
  return {
    taxYear: context.taxYear,
    batchCount: tasks.length,
    transactionCount: tasks.reduce((count, task) => count + task.transactions.length, 0),
  };
}
