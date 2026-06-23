import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath, rename } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { createId } from "./bookkeeping-schema.mjs";

export const CLASSIFICATION_CATEGORIES = Object.freeze([
  "Advertising", "Commissions and fees", "Contract labor", "Insurance",
  "Legal and professional services", "Office/software", "Supplies", "Travel",
  "Meals", "Car and truck", "Phone and internet", "Dues and licenses",
  "Assets/equipment review", "Home office worksheet", "Personal/non-deductible",
  "Other / CPA classify",
  "Car & truck", "Commissions paid", "Legal & professional", "Office expense",
  "Owner draw (non-deductible)", "Personal", "Personal (non-deductible)",
  "Commissions & fees", "Other", "Rent-other", "Telephone",
]);
export const CLASSIFICATION_TAXONOMY_VERSION = "schedule-c-v1";

export const CLASSIFICATION_LIMITS = Object.freeze({
  maxJsonlBytes: 5 * 1024 * 1024,
  maxJsonlLines: 1_000,
  maxProposals: 1_000,
  maxReasonLength: 2_000,
});

const INDUSTRY_PROFILES = new Set(["real_estate", "insurance", "consultant_freelancer"]);
const DEFAULT_INDUSTRY_PROFILE = "consultant_freelancer";
// SYSTEM POLICY (not an IRS rule): below this dollar amount a proposal may
// auto-accept; see references/policy-thresholds.md.
const DEFAULT_AUTO_ACCEPT_THRESHOLD = 250;
// SYSTEM POLICY (not an IRS rule): hard ceiling on the auto-accept threshold.
const MAX_AUTO_ACCEPT_THRESHOLD = 1_000;

function validTaxYear(value) {
  return Number.isInteger(value) && value >= 2000 && value <= 2100;
}

async function requireRegularFile(path, label) {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
  if (!entry.isFile()) throw new Error(`${label} must be a regular file: ${path}`);
  return entry;
}

export async function resolveClassificationProject(project, explicitTaxYear) {
  if (!project) throw new Error("Classification operation requires project");
  const projectEntry = await lstat(project);
  if (projectEntry.isSymbolicLink()) throw new Error(`project cannot be a symbolic link: ${project}`);
  if (!projectEntry.isDirectory()) throw new Error(`project must be a directory: ${project}`);
  const canonicalProject = await realpath(project);
  const work = join(canonicalProject, "work");
  const workEntry = await lstat(work);
  if (workEntry.isSymbolicLink()) throw new Error(`work directory cannot be a symbolic link: ${work}`);
  if (!workEntry.isDirectory()) throw new Error(`work directory must be a directory: ${work}`);
  const canonicalWork = await realpath(work);
  if (!canonicalWork.startsWith(`${canonicalProject}${sep}`)) {
    throw new Error(`work directory must remain inside project: ${work}`);
  }

  const profilePath = resolve(canonicalProject, "profile", "business-profile.json");
  await requireRegularFile(profilePath, "business-profile.json");
  let profile;
  try {
    profile = JSON.parse(await readFile(profilePath, "utf8"));
  } catch {
    throw new Error("business-profile.json is not valid JSON");
  }
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || !validTaxYear(profile.taxYear)) {
    throw new Error("business-profile.json must contain a valid integer taxYear from 2000 through 2100");
  }
  if (explicitTaxYear !== undefined && !validTaxYear(explicitTaxYear)) {
    throw new Error("Explicit tax year must be an integer from 2000 through 2100");
  }
  if (explicitTaxYear !== undefined && explicitTaxYear !== profile.taxYear) {
    throw new Error(`Explicit tax year ${explicitTaxYear} does not match business profile tax year ${profile.taxYear}`);
  }
  const rawIndustry = profile.industryProfile ?? profile.industry_profile ?? DEFAULT_INDUSTRY_PROFILE;
  if (!INDUSTRY_PROFILES.has(rawIndustry)) {
    throw new Error(`Unsupported industry profile: ${rawIndustry}`);
  }
  const rawThreshold = profile.autoAcceptThreshold ?? profile.auto_accept_threshold;
  if (rawThreshold !== undefined &&
      (!Number.isFinite(rawThreshold) || rawThreshold <= 0 || rawThreshold > MAX_AUTO_ACCEPT_THRESHOLD)) {
    throw new Error(`auto-accept threshold must be greater than 0 and at most ${MAX_AUTO_ACCEPT_THRESHOLD}`);
  }
  return {
    project: canonicalProject,
    work: canonicalWork,
    taxYear: explicitTaxYear ?? profile.taxYear,
    industryProfile: rawIndustry,
    autoAcceptThreshold: rawThreshold ?? DEFAULT_AUTO_ACCEPT_THRESHOLD,
  };
}

export async function atomicWriteClassificationFile(path, contents, label) {
  await validateClassificationOutputTarget(path, label);
  const temporary = join(resolve(path, ".."), `.${label}.${randomUUID()}.tmp`);
  const handle = await open(
    temporary,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    const { unlink } = await import("node:fs/promises");
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function validateClassificationOutputTarget(path, label) {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
    if (!entry.isFile()) throw new Error(`${label} must be a regular file: ${path}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function classificationGroupKey(transaction) {
  return [transaction.normalized_payee.trim().toUpperCase(), transaction.account.trim().toUpperCase(), transaction.transaction_date.slice(0, 7)].join("\u0000");
}

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function classificationBatchId(taxYear, transaction, groupKey = classificationGroupKey(transaction)) {
  return `${createId("batch", [taxYear, transaction.account, transaction.normalized_payee, transaction.transaction_date.slice(0, 7)])}_${digest(groupKey).slice(0, 12)}`;
}

export function classificationTaskDigest(taxYear, groupKey, transactions, context = {}) {
  const groundingOptions = (context.groundingOptions ?? []).map((rule) => ({
    grounding_id: rule.grounding_id ?? rule.groundingId,
    tax_year: rule.tax_year ?? rule.taxYear,
    rule_area: rule.rule_area ?? rule.ruleArea,
    source_doc: rule.source_doc ?? rule.sourceDoc,
    source_url: rule.source_url ?? rule.sourceUrl,
    freshness_status: rule.freshness_status ?? rule.freshnessStatus,
    doc_version_date: rule.doc_version_date ?? rule.docVersionDate,
  })).sort((left, right) =>
    left.grounding_id.localeCompare(right.grounding_id) || left.tax_year - right.tax_year
  );
  const canonical = {
    tax_year: taxYear,
    group_key: groupKey,
    industry_profile: context.industryProfile ?? context.industry_profile ?? "",
    taxonomy_version: context.taxonomyVersion ?? context.taxonomy_version ?? "",
    allowed_categories: [...(context.allowedCategories ?? context.allowed_categories ?? [])],
    grounding_options: groundingOptions,
    control: Object.fromEntries(
      Object.entries(context.control ?? {}).sort(([left], [right]) => left.localeCompare(right))
    ),
    transactions: transactions.map((tx) => ({
      tx_id: tx.tx_id,
      date: tx.transaction_date ?? tx.date,
      merchant: tx.payee ?? tx.merchant,
      amount: tx.amount,
      account: tx.account,
      memo: tx.memo,
      direction: tx.direction,
      source_hash: tx.source_hash,
    })),
  };
  return digest(JSON.stringify(canonical));
}

export function classificationGroundingContext(db, taxYear) {
  return db.prepare(`SELECT grounding_id, tax_year, rule_area, source_doc, source_url,
      freshness_status, doc_version_date
    FROM grounding_rules
    WHERE tax_year IN (?, 0)
      AND source_url LIKE 'https://www.irs.gov/%'
      AND rule_area <> ''
    ORDER BY grounding_id, tax_year`).all(taxYear);
}

export function reconstructClassificationTasks(db, context, { includePersistedProposals = false } = {}) {
  const transactions = db.prepare(`SELECT t.*, s.tax_year, s.hash AS source_hash,
      s.extraction_status, c.review_status,
      EXISTS(SELECT 1 FROM classification_proposals p WHERE p.tx_id = t.tx_id) AS has_persisted_proposal
    FROM ledger_transactions t
    JOIN source_documents s ON s.source_id = t.source_id
    LEFT JOIN expense_classifications c ON c.tx_id = t.tx_id
    WHERE s.tax_year = ? ORDER BY t.transaction_date, t.tx_id`).all(context.taxYear)
    .filter((tx) => tx.direction === "outflow" &&
      (tx.review_status !== "Accepted" || (includePersistedProposals && tx.has_persisted_proposal)));
  const groups = new Map();
  for (const transaction of transactions) {
    const key = classificationGroupKey(transaction);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(transaction);
  }
  const groundingContext = classificationGroundingContext(db, context.taxYear);
  const groundingOptions = groundingContext.map((rule) => rule.grounding_id);
  const control = {
    auto_accept_threshold: context.autoAcceptThreshold,
    confidence_threshold: 0.9,
  };
  const digestContext = {
    industryProfile: context.industryProfile,
    taxonomyVersion: CLASSIFICATION_TAXONOMY_VERSION,
    allowedCategories: CLASSIFICATION_CATEGORIES,
    groundingOptions: groundingContext,
    control,
  };
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, rows]) => {
    rows.sort((left, right) => left.transaction_date.localeCompare(right.transaction_date) || left.tx_id.localeCompare(right.tx_id));
    const first = rows[0];
    const month = first.transaction_date.slice(0, 7);
    return {
      batch_id: classificationBatchId(context.taxYear, first, key),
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
      allowed_categories: [...CLASSIFICATION_CATEGORIES],
      grounding_options: groundingOptions,
      control,
    };
  });
}

export async function generateClassificationTasks(db, { project, taxYear } = {}) {
  const context = await resolveClassificationProject(project, taxYear);
  const tasks = reconstructClassificationTasks(db, context);
  const contents = tasks.length === 0 ? "" : `${tasks.map((task) => JSON.stringify(task)).join("\n")}\n`;
  await atomicWriteClassificationFile(join(context.work, "classification_tasks.jsonl"), contents, "classification_tasks.jsonl");
  return {
    taxYear: context.taxYear,
    batchCount: tasks.length,
    transactionCount: tasks.reduce((count, task) => count + task.transactions.length, 0),
  };
}
