import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { CANONICAL_SUFFIX } from "./source-constants.mjs";
import { scheduleLineForCategory } from "./bookkeeping-schema.mjs";
import { CLASSIFICATION_SCHEDULE_LINE, CLASSIFICATION_RULE_AREA } from "./classification-taxonomy.mjs";
import {
  INCOME_CATEGORIES, INCOME_SCHEDULE_LINE, INCOME_INCLUSION,
  expectedGroundingForIncomeCategory, isValidRefundTarget,
} from "./classification-taxonomy.mjs";
import {
  CLASSIFICATION_CATEGORIES,
  reconstructClassificationTasks,
  resolveClassificationProject,
} from "./classification-tasks.mjs";
import { CATEGORY_TO_RULE_AREA } from "./irs-grounding.mjs";
import {
  parseSourceCents,
  readValidationSource,
  ValidationSourceError,
} from "./validation-source-reader.mjs";

const ELIGIBLE_KINDS = new Set(["bank", "cards", "income", "tax_forms"]);
const ELIGIBLE_EXTENSIONS = new Set([".csv", ".xlsx"]);
const FRESH_STATUSES = new Set(["checked", "current", "fresh"]);
const MAX_INVENTORY_BYTES = 5 * 1024 * 1024;
const MAX_TASK_BYTES = 5 * 1024 * 1024;
const MAX_TASK_LINES = 1_000;
const BLOCKER_CHECK_BY_CODE = Object.freeze({
  missing_structured_source: "inventory.integrity",
  source_integrity_mismatch: "inventory.integrity",
  inventory_malformed: "inventory.integrity",
  source_resource_limit: "inventory.integrity",
  source_path_unsafe: "inventory.integrity",
  source_parse_failed: "inventory.integrity",
  unsupported_source_precision: "inventory.integrity",
  missing_sqlite_source: "source.sqlite",
  extra_sqlite_source: "source.sqlite",
  source_hash_mismatch: "source.sqlite",
  source_row_count_mismatch: "source.sqlite",
  source_amount_mismatch: "source.sqlite",
  account_month_mismatch: "account_month.tieout",
  missing_classification: "category_tax_line.tieout",
  inflow_expense_allocation: "category_tax_line.tieout",
  classification_allocation_mismatch: "category_tax_line.tieout",
  category_tax_line_mismatch: "category_tax_line.tieout",
  category_detail_mismatch: "category_tax_line.tieout",
  sqlite_precision_unsupported: "category_tax_line.tieout",
  accepted_category_invalid: "category_tax_line.tieout",
  missing_income_items: "income.tieout",
  income_equation_mismatch: "income.tieout",
  income_deposit_missing: "income.tieout",
  income_deposit_mismatch: "income.tieout",
  income_source_components_missing: "income.tieout",
  income_component_mismatch: "income.tieout",
  income_source_equation_mismatch: "income.tieout",
  proposal_task_malformed: "proposals.committed",
  proposal_artifact_malformed: "proposals.committed",
  proposal_validation_not_passed: "proposals.committed",
  proposal_outcome_missing: "proposals.committed",
  proposal_artifact_mismatch: "proposals.committed",
  proposal_content_mismatch: "proposals.committed",
  accepted_proposal_not_classified: "proposals.committed",
  accepted_proposal_classification_mismatch: "proposals.committed",
  accepted_proposal_category_invalid: "proposals.committed",
  review_routed_classification_accepted: "proposals.committed",
  proposal_review_missing: "proposals.committed",
  task_provenance_mismatch: "proposals.committed",
  accepted_grounding_missing: "grounding.accepted",
  accepted_grounding_wrong_year: "grounding.accepted",
  accepted_grounding_mismatch: "grounding.accepted",
  accepted_grounding_stale: "grounding.accepted",
  income_category_invalid: "income_classification.integrity",
  income_tax_line_mismatch: "income_classification.integrity",
  income_inclusion_mismatch: "income_classification.integrity",
  income_classification_on_outflow: "income_classification.integrity",
  income_classification_grounding_missing: "income_classification.integrity",
  income_classification_grounding_wrong_year: "income_classification.integrity",
  income_classification_grounding_mismatch: "income_classification.integrity",
  income_classification_grounding_stale: "income_classification.integrity",
  income_nets_against_non_refund: "income_classification.integrity",
  income_refund_target_invalid: "income_classification.integrity",
  global_ledger_mismatch: "ledger.global",
  accepted_with_open_review: "reviews.open",
});

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validTaxYear(value) {
  return Number.isInteger(value) && value >= 2000 && value <= 2100;
}

function issue(code, message, evidenceRefs = []) {
  return { code, severity: "blocker", message, evidence_refs: evidenceRefs };
}

function warning(code, message, evidenceRefs = []) {
  return { code, severity: "warning", message, evidence_refs: evidenceRefs };
}

function check(checkId, status, severity, expected, actual, variance, evidenceRefs, message) {
  return {
    check_id: checkId,
    status,
    severity,
    expected,
    actual,
    variance,
    evidence_refs: evidenceRefs,
    message,
  };
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

async function requireRegularFile(path, label, maxBytes) {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${label} is missing`);
    throw error;
  }
  if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
  if (!entry.isFile()) throw new Error(`${label} must be a regular file: ${path}`);
  if (maxBytes !== undefined && entry.size > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
  return entry;
}

export class ValidationLifecycleError extends Error {
  constructor(code, message, context = null) {
    super(message);
    this.code = code;
    this.validationContext = context;
  }
}

async function safeWorkContext(project) {
  if (!project) throw new Error("Package validation requires project");
  let projectEntry;
  try {
    projectEntry = await lstat(project);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new ValidationLifecycleError("project_missing", `Project path does not exist: ${project}`, null);
    }
    throw error;
  }
  if (projectEntry.isSymbolicLink() || !projectEntry.isDirectory()) {
    throw new ValidationLifecycleError("project_unsafe", `project must be a regular directory: ${project}`, null);
  }
  const canonicalProject = await realpath(project);
  const work = join(canonicalProject, "work");
  let workEntry;
  try {
    workEntry = await lstat(work);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(work, { mode: 0o700 });
    workEntry = await lstat(work);
  }
  if (workEntry.isSymbolicLink() || !workEntry.isDirectory()) {
    throw new ValidationLifecycleError("work_unsafe", `work must be a regular directory: ${work}`, null);
  }
  const canonicalWork = await realpath(work);
  if (!canonicalWork.startsWith(`${canonicalProject}${sep}`)) {
    throw new ValidationLifecycleError("work_unsafe", `work directory must remain inside project: ${work}`, null);
  }
  return { project: canonicalProject, work: canonicalWork };
}

export async function prepareValidationContext(project, explicitTaxYear) {
  const base = await safeWorkContext(project);
  const profilePath = join(base.project, "profile", "business-profile.json");
  let profile;
  try {
    await requireRegularFile(profilePath, "business-profile.json", 1024 * 1024);
    profile = parseJson(await readFile(profilePath, "utf8"), "business-profile.json");
  } catch (error) {
    throw new ValidationLifecycleError("profile_invalid", error.message, { ...base, taxYear: validTaxYear(explicitTaxYear) ? explicitTaxYear : null });
  }
  if (!object(profile) || !validTaxYear(profile.taxYear)) {
    throw new ValidationLifecycleError("profile_invalid", "business-profile.json must contain a valid integer taxYear from 2000 through 2100", { ...base, taxYear: validTaxYear(explicitTaxYear) ? explicitTaxYear : null });
  }
  if (explicitTaxYear !== undefined && (!validTaxYear(explicitTaxYear) || explicitTaxYear !== profile.taxYear)) {
    throw new ValidationLifecycleError("tax_year_invalid", `Explicit tax year ${explicitTaxYear} does not match valid profile tax year ${profile.taxYear}`, { ...base, taxYear: profile.taxYear });
  }
  return { ...base, taxYear: explicitTaxYear ?? profile.taxYear };
}

export function inventoryRecords(inventory) {
  if (!object(inventory) || !Array.isArray(inventory.sources)) {
    throw new Error("source_inventory.json must contain a sources array");
  }
  const normalize = (value) => String(value).replaceAll("\\", "/").normalize("NFC");
  // Pre-collect eligible canonical files so a raw structured source superseded by its canonical output can pass the eligibility-mismatch check.
  const eligibleCanonical = new Set();
  for (const source of inventory.sources) {
    if (object(source) && typeof source.path === "string" && source.numericEligible === true) {
      const path = normalize(source.path);
      if (path.endsWith(CANONICAL_SUFFIX)) eligibleCanonical.add(path);
    }
  }
  const paths = new Set();
  const records = [];
  for (const [index, source] of inventory.sources.entries()) {
    if (
      !object(source) || typeof source.path !== "string" ||
      typeof source.hash !== "string" || !/^[a-f0-9]{64}$/i.test(source.hash) ||
      !Number.isSafeInteger(source.size) || source.size < 0 ||
      typeof source.ext !== "string" || typeof source.numericEligible !== "boolean"
    ) {
      throw new Error(`Malformed source_inventory.json source record at index ${index}`);
    }
    const path = normalize(source.path);
    if (paths.has(path)) throw new Error(`Duplicate inventory path: ${path}`);
    paths.add(path);
    const parts = path.split("/");
    const extension = extname(path).toLowerCase();
    const structured = parts[0] === "sources" && parts.length >= 3 &&
      ELIGIBLE_KINDS.has(parts[1]) && ELIGIBLE_EXTENSIONS.has(extension) &&
      !parts.some((part) => !part || part === "." || part === "..");
    if (source.ext.toLowerCase() !== extension) {
      throw new Error(`Inventory eligibility, extension, or category is invalid for ${path}`);
    }
    if (source.numericEligible !== structured) {
      // A raw structured original may be ineligible when superseded by an eligible canonical sibling.
      const canonicalSibling = `${path.slice(0, -extension.length)}${CANONICAL_SUFFIX}`;
      const supersededRaw = structured && source.numericEligible === false &&
        !path.endsWith(CANONICAL_SUFFIX) && eligibleCanonical.has(canonicalSibling);
      if (!supersededRaw) {
        throw new Error(`Inventory eligibility, extension, or category is invalid for ${path}`);
      }
    }
    records.push({ ...source, path, ext: extension });
  }
  return records;
}

function sqliteCents(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} is not numeric`);
  try {
    return parseSourceCents(String(value), label, 0);
  } catch {
    throw new Error(`${label} has unsupported precision: ${value}`);
  }
}

function signedCents(amount, direction, label) {
  const cents = sqliteCents(amount, label);
  const magnitude = cents < 0n ? -cents : cents;
  return direction === "inflow" ? magnitude : -magnitude;
}

function centBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^[+-]?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Invalid integer-cent value: ${value}`);
}

export function sumCentValues(values) {
  let total = 0n;
  for (const value of values) total += centBigInt(value);
  return total.toString();
}

export function subtractCentValues(left, right) {
  return (centBigInt(left) - centBigInt(right)).toString();
}

function serializeAggregate(value) {
  return { ...value, amount_cents: centBigInt(value.amount_cents).toString() };
}

function emptyIncomeTotals() {
  return {
    count: 0,
    gross_receipts_cents: 0n,
    refunds_cents: 0n,
    fees_cents: 0n,
    net_deposit_cents: 0n,
  };
}

function addIncomeTotals(target, values) {
  target.count += 1;
  target.gross_receipts_cents += centBigInt(values.gross_receipts_cents);
  target.refunds_cents += centBigInt(values.refunds_cents);
  target.fees_cents += centBigInt(values.fees_cents);
  target.net_deposit_cents += centBigInt(values.net_deposit_cents);
  return target;
}

function serializeIncomeTotals(value) {
  return {
    count: value.count,
    gross_receipts_cents: value.gross_receipts_cents.toString(),
    refunds_cents: value.refunds_cents.toString(),
    fees_cents: value.fees_cents.toString(),
    net_deposit_cents: value.net_deposit_cents.toString(),
  };
}

function incomeTotalsEqual(left, right) {
  return left.count === right.count &&
    left.gross_receipts_cents === right.gross_receipts_cents &&
    left.refunds_cents === right.refunds_cents &&
    left.fees_cents === right.fees_cents &&
    left.net_deposit_cents === right.net_deposit_cents;
}

function incomeComponentSignature(values) {
  return [
    values.gross_receipts_cents,
    values.refunds_cents,
    values.fees_cents,
    values.net_deposit_cents,
  ].map((value) => centBigInt(value).toString()).join(":");
}

function aggregate(rows, key, value = (row) => row.signed_cents) {
  const map = new Map();
  for (const row of rows) {
    const id = key(row);
    const current = map.get(id) ?? { count: 0, amount_cents: 0n };
    current.count += 1;
    current.amount_cents += centBigInt(value(row));
    map.set(id, current);
  }
  return map;
}

function mapObject(map) {
  return Object.fromEntries([...map.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, serializeAggregate(value)]));
}

function mapDiff(expected, actual) {
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  const differences = [];
  for (const key of [...keys].sort()) {
    const left = expected.get(key) ?? { count: 0, amount_cents: 0n };
    const right = actual.get(key) ?? { count: 0, amount_cents: 0n };
    if (left.count !== right.count || left.amount_cents !== right.amount_cents) {
      differences.push({
        key,
        expected: serializeAggregate(left),
        actual: serializeAggregate(right),
        variance: {
          count: right.count - left.count,
          amount_cents: (right.amount_cents - left.amount_cents).toString(),
        },
      });
    }
  }
  return differences;
}

function expectedScheduleLine(category) {
  return CLASSIFICATION_SCHEDULE_LINE[category] ?? scheduleLineForCategory(category);
}

function expectedRuleArea(category) {
  return CLASSIFICATION_RULE_AREA[category] ?? CATEGORY_TO_RULE_AREA[category] ?? "schedule-c";
}

function allocatedCents(amountCents, percentage, label) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(percentage));
  if (!match) throw new Error(`${label} has invalid percentage ${percentage}`);
  const scale = 10n ** BigInt((match[2] ?? "").length);
  const numerator = BigInt(match[1]) * scale + BigInt(match[2] ?? "0");
  const denominator = 100n * scale;
  const product = centBigInt(amountCents) * numerator;
  if (product % denominator !== 0n) throw new Error(`${label} does not resolve to whole cents`);
  return product / denominator;
}

async function optionalRegularText(path, label, maxBytes = MAX_TASK_BYTES) {
  try {
    await requireRegularFile(path, label, maxBytes);
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.message === `${label} is missing`) return null;
    throw error;
  }
}

function assertNoDuplicateJsonKeys(text) {
  let offset = 0;
  const whitespace = () => { while (/\s/.test(text[offset] ?? "")) offset += 1; };
  const parseString = () => {
    const start = offset++;
    while (offset < text.length) {
      if (text[offset] === "\\") offset += 2;
      else if (text[offset++] === '"') return JSON.parse(text.slice(start, offset));
    }
    throw new Error("unterminated JSON string");
  };
  const parseValue = () => {
    whitespace();
    if (text[offset] === "{") return parseObject();
    if (text[offset] === "[") return parseArray();
    if (text[offset] === '"') return parseString();
    const start = offset;
    while (offset < text.length && !/[\s,\]}]/.test(text[offset])) offset += 1;
    JSON.parse(text.slice(start, offset));
  };
  const parseObject = () => {
    offset += 1;
    whitespace();
    const keys = new Set();
    if (text[offset] === "}") { offset += 1; return; }
    while (offset < text.length) {
      whitespace();
      if (text[offset] !== '"') throw new Error("JSON object key must be a string");
      const key = parseString();
      if (keys.has(key)) throw new Error(`duplicate JSON object key ${key}`);
      keys.add(key);
      whitespace();
      if (text[offset++] !== ":") throw new Error("JSON object key requires a colon");
      parseValue();
      whitespace();
      const separator = text[offset++];
      if (separator === "}") return;
      if (separator !== ",") throw new Error("JSON object requires a comma or closing brace");
    }
    throw new Error("unterminated JSON object");
  };
  const parseArray = () => {
    offset += 1;
    whitespace();
    if (text[offset] === "]") { offset += 1; return; }
    while (offset < text.length) {
      parseValue();
      whitespace();
      const separator = text[offset++];
      if (separator === "]") return;
      if (separator !== ",") throw new Error("JSON array requires a comma or closing bracket");
    }
    throw new Error("unterminated JSON array");
  };
  parseValue();
  whitespace();
  if (offset !== text.length) throw new Error("trailing JSON content");
}

function exactKnownFields(value, required, allowed, label) {
  if (!object(value)) throw new Error(`${label} must be an object`);
  for (const field of required) if (!(field in value)) throw new Error(`${label} missing ${field}`);
  for (const field of Object.keys(value)) if (!allowed.has(field)) throw new Error(`${label} has unexpected field ${field}`);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

async function taskTransactionIds(work) {
  const text = await optionalRegularText(join(work, "classification_tasks.jsonl"), "classification_tasks.jsonl");
  if (text === null || text === "") return { exists: text !== null, hasContent: false, ids: new Set(), batches: new Map(), tasks: [], errors: [] };
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const errors = [];
  const ids = new Set();
  const batches = new Map();
  const tasks = [];
  const taskFields = new Set(["batch_id", "task_digest", "tax_year", "industry_profile", "taxonomy_version", "transactions", "allowed_categories", "grounding_options", "control"]);
  if (lines.length > MAX_TASK_LINES) errors.push(`classification_tasks.jsonl exceeds ${MAX_TASK_LINES} lines`);
  for (const [index, line] of lines.entries()) {
    try {
      if (!line.trim()) throw new Error("blank JSONL line");
      assertNoDuplicateJsonKeys(line);
      const task = JSON.parse(line);
      exactKnownFields(task, ["batch_id", "task_digest", "transactions"], taskFields, "task");
      if (typeof task.batch_id !== "string" || !task.batch_id || !/^[a-f0-9]{64}$/.test(task.task_digest) || !Array.isArray(task.transactions)) throw new Error("task batch_id, task_digest, or transactions is invalid");
      if (batches.has(task.batch_id)) throw new Error(`duplicate task batch_id ${task.batch_id}`);
      const members = new Set();
      for (const transaction of task.transactions) {
        if (!object(transaction) || typeof transaction.tx_id !== "string" || !transaction.tx_id) throw new Error("task transaction requires tx_id");
        if (ids.has(transaction.tx_id)) throw new Error(`duplicate task tx_id ${transaction.tx_id}`);
        ids.add(transaction.tx_id);
        members.add(transaction.tx_id);
      }
      batches.set(task.batch_id, { task_digest: task.task_digest, members });
      tasks.push(task);
    } catch (error) {
      errors.push(`classification_tasks.jsonl line ${index + 1}: ${error.message}`);
    }
  }
  return { exists: true, hasContent: true, ids, batches, tasks, errors };
}

async function proposalTransactionIds(work, taskInfo) {
  const text = await optionalRegularText(join(work, "classification_proposals.jsonl"), "classification_proposals.jsonl");
  if (text === null || text === "") return { exists: text !== null, hasContent: false, ids: new Set(), outcomes: new Map(), errors: [] };
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const errors = [];
  const ids = new Set();
  const outcomes = new Map();
  const seenBatches = new Set();
  const batchFields = new Set(["batch_id", "task_digest", "model_context", "proposals"]);
  const contextFields = new Set(["prompt_version", "taxonomy_version"]);
  const proposalFields = new Set(["tx_id", "proposed_category", "proposed_business_use_pct", "confidence", "grounding_id", "reason", "needs_user_question", "question"]);
  if (lines.length > MAX_TASK_LINES) errors.push(`classification_proposals.jsonl exceeds ${MAX_TASK_LINES} lines`);
  for (const [index, line] of lines.entries()) {
    try {
      if (!line.trim()) throw new Error("blank JSONL line");
      assertNoDuplicateJsonKeys(line);
      const batch = JSON.parse(line);
      exactKnownFields(batch, [...batchFields], batchFields, "proposal batch");
      if (typeof batch.batch_id !== "string" || !batch.batch_id || !/^[a-f0-9]{64}$/.test(batch.task_digest) || !object(batch.model_context) || !Array.isArray(batch.proposals)) throw new Error("proposal batch metadata is invalid");
      exactKnownFields(batch.model_context, [...contextFields], contextFields, "proposal model_context");
      if ([...contextFields].some((field) => typeof batch.model_context[field] !== "string" || !batch.model_context[field])) throw new Error("proposal model_context fields must be non-empty strings");
      if (seenBatches.has(batch.batch_id)) throw new Error(`duplicate proposal batch_id ${batch.batch_id}`);
      seenBatches.add(batch.batch_id);
      const task = taskInfo.batches.get(batch.batch_id);
      if (!task || task.task_digest !== batch.task_digest) throw new Error(`proposal batch ${batch.batch_id} does not match current task digest`);
      for (const proposal of batch.proposals) {
        exactKnownFields(proposal, [...proposalFields], proposalFields, "proposal");
        if (typeof proposal.tx_id !== "string" || !proposal.tx_id || typeof proposal.proposed_category !== "string" || !Number.isFinite(proposal.proposed_business_use_pct) || !Number.isFinite(proposal.confidence) || typeof proposal.grounding_id !== "string" || typeof proposal.reason !== "string" || typeof proposal.needs_user_question !== "boolean" || typeof proposal.question !== "string") throw new Error("proposal fields have invalid types");
        if (ids.has(proposal.tx_id)) throw new Error(`duplicate proposal tx_id ${proposal.tx_id}`);
        if (!task.members.has(proposal.tx_id)) throw new Error(`proposal tx_id ${proposal.tx_id} is not in task batch ${batch.batch_id}`);
        ids.add(proposal.tx_id);
        outcomes.set(proposal.tx_id, { batch_id: batch.batch_id, task_digest: batch.task_digest, model_context: batch.model_context, ...proposal });
      }
    } catch (error) {
      errors.push(`classification_proposals.jsonl line ${index + 1}: ${error.message}`);
    }
  }
  return { exists: true, hasContent: true, ids, outcomes, errors };
}

function markdownReport(result) {
  const lines = [
    "# Package Validation Report",
    "",
    `- Run ID: ${result.run_id}`,
    `- Tax year: ${result.tax_year}`,
    `- Generated at: ${result.generated_at}`,
    `- Status: ${result.status.toUpperCase()}`,
    `- Blockers: ${result.blockers.length}`,
    `- Warnings: ${result.warnings.length}`,
    "",
    "## Checks",
    "",
    "| Check | Status | Severity | Message |",
    "| --- | --- | --- | --- |",
    ...result.checks.map((item) => `| ${item.check_id} | ${item.status} | ${item.severity} | ${item.message.replaceAll("|", "\\|")} |`),
  ];
  if (result.blockers.length) {
    lines.push("", "## Blockers", "", ...result.blockers.map((item) => `- **${item.code}**: ${item.message}`));
  }
  if (result.warnings.length) {
    lines.push("", "## Warnings", "", ...result.warnings.map((item) => `- **${item.code}**: ${item.message}`));
  }
  lines.push("", "## Structured report", "", "```json", JSON.stringify(result, null, 2), "```");
  return `${lines.join("\n")}\n`;
}

async function validateOutput(path, label) {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
    if (!entry.isFile()) throw new Error(`${label} must be a regular file: ${path}`);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function writeTemporary(path, contents) {
  const handle = await open(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function requireSafeDirectory(path, label, { create = false } = {}) {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT" || !create) throw error;
    await mkdir(path, { mode: 0o700 });
    entry = await lstat(path);
  }
  if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
  if (!entry.isDirectory()) throw new Error(`${label} must be a directory: ${path}`);
}

async function atomicReplace(path, contents, label) {
  await validateOutput(path, label);
  const temporary = join(resolve(path, ".."), `.${label}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeTemporary(temporary, contents);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function publishReports(work, result, reportFault) {
  const jsonPath = join(work, "validation_report.json");
  const mdPath = join(work, "validation_report.md");
  const manifestPath = join(work, "validation_report_manifest.json");
  const runsRoot = join(work, "validation_runs");
  await requireSafeDirectory(work, "work");
  await requireSafeDirectory(runsRoot, "validation_runs", { create: true });
  await validateOutput(jsonPath, "validation_report.json");
  await validateOutput(mdPath, "validation_report.md");
  await validateOutput(manifestPath, "validation_report_manifest.json");

  const runDirectory = join(runsRoot, result.run_id);
  await mkdir(runDirectory, { mode: 0o700 });
  await requireSafeDirectory(runDirectory, `validation run ${result.run_id}`);
  const versionedJsonPath = join(runDirectory, "validation_report.json");
  const versionedMarkdownPath = join(runDirectory, "validation_report.md");
  const jsonContents = `${JSON.stringify(result, null, 2)}\n`;
  const markdownContents = markdownReport(result);
  await writeTemporary(versionedJsonPath, jsonContents);
  if (reportFault === "after_versioned_json") {
    throw new Error("Injected report publication interruption after versioned JSON");
  }
  await writeTemporary(versionedMarkdownPath, markdownContents);

  const jsonBytes = await readFile(versionedJsonPath);
  const markdownBytes = await readFile(versionedMarkdownPath);
  const jsonHash = createHash("sha256").update(jsonBytes).digest("hex");
  const markdownHash = createHash("sha256").update(markdownBytes).digest("hex");
  if (JSON.parse(jsonBytes).run_id !== result.run_id || markdownJsonRunId(markdownBytes.toString("utf8")) !== result.run_id) {
    throw new Error(`Versioned validation pair failed run_id verification: ${result.run_id}`);
  }

  await atomicReplace(jsonPath, jsonContents, "validation_report.json");
  if (reportFault === "after_latest_json") {
    throw new Error("Injected report publication interruption after latest JSON");
  }
  await atomicReplace(mdPath, markdownContents, "validation_report.md");
  const manifest = {
    run_id: result.run_id,
    json_path: `validation_runs/${result.run_id}/validation_report.json`,
    markdown_path: `validation_runs/${result.run_id}/validation_report.md`,
    json_sha256: jsonHash,
    markdown_sha256: markdownHash,
    status: result.status,
  };
  await atomicReplace(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "validation_report_manifest.json");
  return manifest;
}

function markdownJsonRunId(markdown) {
  const match = markdown.match(/## Structured report\n\n```json\n([\s\S]*?)\n```/);
  if (!match) return null;
  return JSON.parse(match[1]).run_id;
}

function lifecycleResult(taxYear, code, message) {
  const generatedAt = new Date().toISOString();
  const runId = `validation_${validTaxYear(taxYear) ? taxYear : "unknown"}_${createHash("sha256").update(`${generatedAt}:${randomUUID()}:${code}`).digest("hex").slice(0, 16)}`;
  const lifecycleCheck = check("lifecycle.prerequisites", "failed", "blocker", { valid_project_lifecycle: true }, { valid_project_lifecycle: false }, { failed: 1 }, [], message);
  return {
    run_id: runId,
    tax_year: validTaxYear(taxYear) ? taxYear : null,
    generated_at: generatedAt,
    status: "failed",
    blockers: [{ ...issue(code, message), check_id: lifecycleCheck.check_id }],
    warnings: [],
    checks: [lifecycleCheck],
  };
}

export async function publishLifecycleFailure(context, code, message, reportFault) {
  const result = lifecycleResult(context?.taxYear, code, message);
  if (context?.work) await publishReports(context.work, result, reportFault);
  return result;
}

function addFailure(result, code, message, refs = []) {
  if (!result.blockers.some((item) => item.code === code && item.message === message)) {
    result.blockers.push(issue(code, message, refs));
  }
}

export async function validatePackage(db, { project, taxYear: explicitTaxYear, reportFault } = {}) {
  let context;
  try {
    context = await prepareValidationContext(project, explicitTaxYear);
  } catch (error) {
    if (error instanceof ValidationLifecycleError && error.validationContext?.work) {
      return publishLifecycleFailure(error.validationContext, error.code, error.message, reportFault);
    }
    throw error;
  }
  const generatedAt = new Date().toISOString();
  const result = { tax_year: context.taxYear, generated_at: generatedAt, status: "failed", blockers: [], warnings: [], checks: [] };
  const inventoryPath = join(context.work, "source_inventory.json");
  let inventory = [];
  let rawSources = [];

  try {
    await requireRegularFile(inventoryPath, "source_inventory.json", MAX_INVENTORY_BYTES);
    inventory = inventoryRecords(parseJson(await readFile(inventoryPath, "utf8"), "source_inventory.json"));
    const eligible = inventory.filter((source) => source.numericEligible);
    if (!eligible.length) addFailure(result, "missing_structured_source", "At least one eligible structured numeric source is required.", ["work/source_inventory.json"]);
    for (const source of eligible) rawSources.push(await readValidationSource(context.project, source, context.taxYear));
    result.checks.push(check(
      "inventory.integrity", result.blockers.length ? "failed" : "matched", "blocker",
      { eligible_sources_minimum: 1, inventory_records: inventory.length },
      { eligible_sources: eligible.length, verified_sources: rawSources.length },
      { unverified_sources: eligible.length - rawSources.length },
      ["work/source_inventory.json", ...eligible.map((source) => source.path)],
      result.blockers.length ? "Source inventory integrity failed." : "Every eligible source hash, size, path, category, and extension is verified."
    ));
  } catch (error) {
    const code = error instanceof ValidationSourceError ? error.code :
      /exceeds/.test(error.message) ? "source_resource_limit" : "inventory_malformed";
    addFailure(result, code, error.message, ["work/source_inventory.json"]);
    result.checks.push(check("inventory.integrity", "failed", "blocker", { valid: true }, { valid: false }, { valid: -1 }, ["work/source_inventory.json"], error.message));
  }

  const sourceRows = rawSources.flatMap((source) => source.rows.map((row) => ({ ...row, source_path: source.path })));
  const sourceByPath = new Map(rawSources.map((source) => [source.path, source]));
  const documents = db.prepare("SELECT * FROM source_documents WHERE tax_year = ? ORDER BY platform").all(context.taxYear);
  const documentByPath = new Map(documents.map((document) => [document.platform.replaceAll("\\", "/"), document]));
  const ledger = db.prepare(`SELECT t.*, s.platform AS source_path FROM ledger_transactions t
    JOIN source_documents s ON s.source_id = t.source_id WHERE s.tax_year = ? ORDER BY t.tx_id`).all(context.taxYear);

  const sourceExpected = new Map();
  for (const source of rawSources) sourceExpected.set(source.path, {
    count: source.rows.length,
    amount_cents: source.rows.reduce((sum, row) => sum + row.signed_cents, 0n),
  });
  const ledgerBySource = aggregate(ledger, (row) => row.source_path.replaceAll("\\", "/"), (row) => signedCents(row.amount, row.direction, `ledger ${row.tx_id} amount`));
  const sourceDifferences = mapDiff(sourceExpected, ledgerBySource);
  for (const source of rawSources) {
    const document = documentByPath.get(source.path);
    if (!document) addFailure(result, "missing_sqlite_source", `SQLite source_documents is missing ${source.path}.`, [source.path]);
    else {
      if (document.hash.toLowerCase() !== source.hash.toLowerCase()) addFailure(result, "source_hash_mismatch", `SQLite source hash differs for ${source.path}.`, [source.path, `sqlite:source_documents:${document.source_id}`]);
      if (document.row_count !== source.rows.length) addFailure(result, "source_row_count_mismatch", `SQLite source row count differs for ${source.path}.`, [source.path, `sqlite:source_documents:${document.source_id}`]);
    }
  }
  for (const document of documents) {
    if (!sourceByPath.has(document.platform.replaceAll("\\", "/"))) addFailure(result, "extra_sqlite_source", `SQLite contains an extra source ${document.platform}.`, [`sqlite:source_documents:${document.source_id}`]);
  }
  for (const difference of sourceDifferences) {
    const code = difference.expected.count !== difference.actual.count ? "source_row_count_mismatch" : "source_amount_mismatch";
    addFailure(result, code, `Source and SQLite ledger differ for ${difference.key}.`, [difference.key, "sqlite:ledger_transactions"]);
  }
  result.checks.push(check(
    "source.sqlite", sourceDifferences.length || result.blockers.some((item) => ["missing_sqlite_source", "extra_sqlite_source", "source_hash_mismatch", "source_row_count_mismatch", "source_amount_mismatch"].includes(item.code)) ? "failed" : "matched",
    "blocker", {
      raw_sources: rawSources.map((source) => ({
        path: source.path,
        hash: source.hash,
        row_count: source.rows.length,
        amount_cents: (sourceExpected.get(source.path)?.amount_cents ?? 0n).toString(),
      })),
      ledger_by_source: mapObject(sourceExpected),
    }, {
      source_documents: documents.map((document) => ({ source_id: document.source_id, path: document.platform.replaceAll("\\", "/"), hash: document.hash, row_count: document.row_count })),
      ledger_by_source: mapObject(ledgerBySource),
    }, { differences: sourceDifferences },
    [...sourceExpected.keys(), "sqlite:source_documents", "sqlite:ledger_transactions"],
    sourceDifferences.length ? "Raw source rows do not tie to SQLite by source." : "Raw source rows tie to SQLite source documents and ledger rows."
  ));

  const expectedAccountMonth = aggregate(sourceRows, (row) => `${row.account}\u0000${row.month}\u0000${row.direction}`);
  const actualAccountMonth = aggregate(ledger, (row) => `${row.account}\u0000${row.transaction_date.slice(0, 7)}\u0000${row.direction}`, (row) => signedCents(row.amount, row.direction, `ledger ${row.tx_id} amount`));
  const accountDifferences = mapDiff(expectedAccountMonth, actualAccountMonth);
  if (accountDifferences.length) addFailure(result, "account_month_mismatch", "Account/month/direction totals differ between raw sources and SQLite.", ["sources/*", "sqlite:ledger_transactions"]);
  result.checks.push(check("account_month.tieout", accountDifferences.length ? "failed" : "matched", "blocker", mapObject(expectedAccountMonth), mapObject(actualAccountMonth), { differences: accountDifferences }, ["sources/*", "sqlite:ledger_transactions"], accountDifferences.length ? "Account/month tie-out failed." : "Account/month/direction counts and cents tie."));

  const details = db.prepare(`SELECT t.tx_id, t.amount, t.direction, c.* FROM ledger_transactions t
    JOIN source_documents s ON s.source_id = t.source_id
    LEFT JOIN expense_classifications c ON c.tx_id = t.tx_id WHERE s.tax_year = ? ORDER BY t.tx_id`).all(context.taxYear);
  const jsCategory = new Map();
  for (const row of details) {
    if (!row.prelim_category) {
      addFailure(result, "missing_classification", `Transaction ${row.tx_id} has no classification.`, [`sqlite:ledger_transactions:${row.tx_id}`]);
      continue;
    }
    if (
      row.review_status === "Accepted" &&
      (!CLASSIFICATION_CATEGORIES.includes(row.prelim_category) ||
        row.prelim_category === "Other / CPA classify" ||
        expectedScheduleLine(row.prelim_category) === "CPA classify")
    ) {
      addFailure(result, "accepted_category_invalid", `Accepted classification ${row.tx_id} uses a category outside the closed filing taxonomy.`, [`sqlite:expense_classifications:${row.tx_id}`]);
    }
    let deductible;
    let personal;
    let amount;
    try {
      deductible = sqliteCents(row.deductible_staging_amount, `classification ${row.tx_id} deductible`);
      personal = sqliteCents(row.personal_amount, `classification ${row.tx_id} personal`);
      amount = sqliteCents(row.amount, `ledger ${row.tx_id} amount`);
    } catch (error) {
      addFailure(result, "sqlite_precision_unsupported", error.message, [`sqlite:expense_classifications:${row.tx_id}`]);
      continue;
    }
    if (row.direction === "inflow" && (deductible !== 0n || personal !== 0n)) {
      addFailure(result, "inflow_expense_allocation", `Inflow ${row.tx_id} has an expense allocation.`, [`sqlite:expense_classifications:${row.tx_id}`]);
    }
    if (row.direction === "outflow" && deductible + personal !== amount) {
      addFailure(result, "classification_allocation_mismatch", `Deductible plus personal cents do not tie to outflow ${row.tx_id}.`, [`sqlite:expense_classifications:${row.tx_id}`]);
    }
    if (row.schedule_c_line_staging !== expectedScheduleLine(row.prelim_category)) {
      addFailure(result, "category_tax_line_mismatch", `Category and Schedule C line disagree for ${row.tx_id}.`, [`sqlite:expense_classifications:${row.tx_id}`]);
    }
    const key = `${row.prelim_category}\u0000${row.schedule_c_line_staging}`;
    const current = jsCategory.get(key) ?? { count: 0, amount_cents: 0n };
    current.count += 1;
    current.amount_cents += deductible;
    jsCategory.set(key, current);
  }
  const sqlCategoryRows = db.prepare(`SELECT /* validation_category_detail_path */
    c.prelim_category, c.schedule_c_line_staging, c.deductible_staging_amount,
    t.tx_id
    FROM expense_classifications c JOIN ledger_transactions t ON t.tx_id = c.tx_id
    JOIN source_documents s ON s.source_id = t.source_id WHERE s.tax_year = ?
    ORDER BY c.prelim_category, c.schedule_c_line_staging, t.tx_id`).all(context.taxYear);
  const sqlCategory = aggregate(
    sqlCategoryRows,
    (row) => `${row.prelim_category}\u0000${row.schedule_c_line_staging}`,
    (row) => sqliteCents(row.deductible_staging_amount, `SQL category ${row.prelim_category} ${row.tx_id}`)
  );
  const categoryDifferences = mapDiff(jsCategory, sqlCategory);
  if (categoryDifferences.length) addFailure(result, "category_detail_mismatch", "Category/tax-line grouped totals do not tie to classification detail.", ["sqlite:expense_classifications"]);
  const categoryFailed = categoryDifferences.length || result.blockers.some((item) => ["missing_classification", "inflow_expense_allocation", "classification_allocation_mismatch", "category_tax_line_mismatch", "category_detail_mismatch", "sqlite_precision_unsupported", "accepted_category_invalid"].includes(item.code));
  result.checks.push(check("category_tax_line.tieout", categoryFailed ? "failed" : "matched", "blocker", mapObject(jsCategory), mapObject(sqlCategory), { differences: categoryDifferences }, ["sqlite:ledger_transactions", "sqlite:expense_classifications"], categoryFailed ? "Classification detail or grouped category/tax-line tie-out failed." : "Classification allocations and category/tax-line totals tie in integer cents."));

  // Income classification integrity (SP2): income classifications are preliminary
  // and never auto-accepted, so they get no provenance re-derivation, but a tampered
  // category/line/inclusion/grounding must still fail closed. Symmetric with expense gates.
  const incomeClassificationRows = db.prepare(`SELECT ic.*, t.direction FROM income_classifications ic
    JOIN ledger_transactions t ON t.tx_id = ic.tx_id
    JOIN source_documents s ON s.source_id = t.source_id
    WHERE s.tax_year = ? ORDER BY ic.tx_id`).all(context.taxYear);
  let incomeIntegrityFailed = false;
  for (const row of incomeClassificationRows) {
    const cat = row.income_category;
    const ref = `sqlite:income_classifications:${row.tx_id}`;
    if (!INCOME_CATEGORIES.includes(cat)) {
      addFailure(result, "income_category_invalid", `Income classification ${row.tx_id} uses a category outside the income taxonomy.`, [ref]);
      incomeIntegrityFailed = true;
      continue;
    }
    if (row.direction !== "inflow") {
      addFailure(result, "income_classification_on_outflow", `Outflow ${row.tx_id} has an income classification.`, [ref]);
      incomeIntegrityFailed = true;
    }
    if (row.schedule_c_line_staging !== INCOME_SCHEDULE_LINE[cat]) {
      addFailure(result, "income_tax_line_mismatch", `Income category and Schedule C line disagree for ${row.tx_id}.`, [ref]);
      incomeIntegrityFailed = true;
    }
    if (row.included_in_income !== (INCOME_INCLUSION[cat] ? 1 : 0)) {
      addFailure(result, "income_inclusion_mismatch", `Income inclusion flag disagrees with category for ${row.tx_id}.`, [ref]);
      incomeIntegrityFailed = true;
    }
    // SP3: only refunds may net against an expense category, and only against a
    // valid (deductible, non-staging) target. Over-netting is a review item, not a blocker.
    const netsTarget = row.nets_against_category ?? "";
    if (netsTarget !== "") {
      if (cat !== "Refund / reimbursement") {
        addFailure(result, "income_nets_against_non_refund", `Income classification ${row.tx_id} nets against an expense category but is not a refund.`, [ref]);
        incomeIntegrityFailed = true;
      } else if (!isValidRefundTarget(netsTarget)) {
        addFailure(result, "income_refund_target_invalid", `Income classification ${row.tx_id} nets against an invalid target ${netsTarget}.`, [ref]);
        incomeIntegrityFailed = true;
      }
    }
    const grounding = db.prepare("SELECT * FROM grounding_rules WHERE grounding_id = ?").get(row.grounding_id);
    if (!grounding) {
      addFailure(result, "income_classification_grounding_missing", `Income classification ${row.tx_id} references missing grounding ${row.grounding_id}.`, [ref]);
      incomeIntegrityFailed = true;
      continue;
    }
    if (grounding.tax_year !== 0 && grounding.tax_year !== context.taxYear) {
      addFailure(result, "income_classification_grounding_wrong_year", `Income grounding ${row.grounding_id} is for tax year ${grounding.tax_year}.`, [ref, `sqlite:grounding_rules:${row.grounding_id}`]);
      incomeIntegrityFailed = true;
    }
    const selected = expectedGroundingForIncomeCategory(cat, context.taxYear);
    if (!selected || grounding.rule_area !== selected.ruleArea || !String(grounding.source_url).startsWith("https://www.irs.gov/")) {
      addFailure(result, "income_classification_grounding_mismatch", `Income grounding ${row.grounding_id} does not match category rule area or IRS URL.`, [ref, `sqlite:grounding_rules:${row.grounding_id}`]);
      incomeIntegrityFailed = true;
    }
    if (!FRESH_STATUSES.has(String(grounding.freshness_status).toLowerCase())) {
      addFailure(result, "income_classification_grounding_stale", `Income grounding ${row.grounding_id} is not fresh.`, [ref, `sqlite:grounding_rules:${row.grounding_id}`]);
      incomeIntegrityFailed = true;
    }
  }
  result.checks.push(check(
    "income_classification.integrity", incomeIntegrityFailed ? "failed" : "matched", "blocker",
    { income_classifications: incomeClassificationRows.length },
    { invalid: result.blockers.filter((item) => BLOCKER_CHECK_BY_CODE[item.code] === "income_classification.integrity").length },
    {},
    ["sqlite:income_classifications", "sqlite:ledger_transactions", "sqlite:grounding_rules"],
    incomeIntegrityFailed ? "Income classification taxonomy, inclusion, line, or grounding integrity failed." : "Income classifications tie to the income taxonomy and fresh IRS grounding."
  ));

  const incomeRows = db.prepare(`SELECT i.* FROM income_items i JOIN source_documents s ON s.source_id = i.source_id WHERE s.tax_year = ? ORDER BY i.income_id`).all(context.taxYear);
  const incomeSources = rawSources.filter((source) => source.kind === "income");
  let incomeFailed = false;
  if (incomeSources.length && !incomeRows.length) {
    addFailure(result, "missing_income_items", "Income source files exist but income_items has no records.", incomeSources.map((source) => source.path));
    incomeFailed = true;
  }
  const incomeSourceIds = new Set(incomeRows.map((row) => row.source_id));
  const relevantIncomeSources = rawSources.filter((source) => {
    const document = documentByPath.get(source.path);
    return source.kind === "income" || (document && incomeSourceIds.has(document.source_id));
  });
  const sourceIncomeByMapping = new Map();
  const sourceIncomeItemsByMapping = new Map();
  const sourceIncomeTotal = emptyIncomeTotals();
  for (const source of relevantIncomeSources) {
    const document = documentByPath.get(source.path);
    if (!document || source.rows.some((row) => !row.income_components)) {
      addFailure(result, "income_source_components_missing", `Income evidence ${source.path} lacks explicit gross_receipts, refunds, fees, and net_deposit columns.`, [source.path, document ? `sqlite:source_documents:${document.source_id}` : "sqlite:source_documents"]);
      incomeFailed = true;
      continue;
    }
    for (const row of source.rows) {
      const components = row.income_components;
      if (components.gross_receipts_cents - components.refunds_cents - components.fees_cents !== components.net_deposit_cents) {
        addFailure(result, "income_source_equation_mismatch", `Income source ${source.path} row ${row.row_number} does not satisfy gross - refunds - fees = net deposit.`, [source.path]);
        incomeFailed = true;
      }
      const key = `${document.source_id}\u0000${row.account}`;
      const mapped = sourceIncomeByMapping.get(key) ?? emptyIncomeTotals();
      addIncomeTotals(mapped, components);
      sourceIncomeByMapping.set(key, mapped);
      const signatures = sourceIncomeItemsByMapping.get(key) ?? [];
      signatures.push(incomeComponentSignature(components));
      sourceIncomeItemsByMapping.set(key, signatures);
      addIncomeTotals(sourceIncomeTotal, components);
    }
  }
  const dbIncomeByMapping = new Map();
  const dbIncomeItemsByMapping = new Map();
  const dbIncomeTotal = emptyIncomeTotals();
  for (const row of incomeRows) {
    const gross = sqliteCents(row.gross_receipts, `income ${row.income_id} gross_receipts`);
    const refunds = sqliteCents(row.refunds, `income ${row.income_id} refunds`);
    const fees = sqliteCents(row.fees, `income ${row.income_id} fees`);
    const net = sqliteCents(row.net_deposit, `income ${row.income_id} net_deposit`);
    if (gross - refunds - fees !== net) {
      addFailure(result, "income_equation_mismatch", `Income ${row.income_id} does not satisfy gross - refunds - fees = net deposit.`, [`sqlite:income_items:${row.income_id}`]);
      incomeFailed = true;
    }
    const values = {
      gross_receipts_cents: gross,
      refunds_cents: refunds,
      fees_cents: fees,
      net_deposit_cents: net,
    };
    const key = `${row.source_id}\u0000${row.deposit_account}`;
    const mapped = dbIncomeByMapping.get(key) ?? emptyIncomeTotals();
    addIncomeTotals(mapped, values);
    dbIncomeByMapping.set(key, mapped);
    const signatures = dbIncomeItemsByMapping.get(key) ?? [];
    signatures.push(incomeComponentSignature(values));
    dbIncomeItemsByMapping.set(key, signatures);
    addIncomeTotals(dbIncomeTotal, values);
  }
  const incomeMappingKeys = new Set([...sourceIncomeByMapping.keys(), ...dbIncomeByMapping.keys()]);
  for (const key of incomeMappingKeys) {
    const sourceTotal = sourceIncomeByMapping.get(key);
    const dbTotal = dbIncomeByMapping.get(key);
    const sourceItems = [...(sourceIncomeItemsByMapping.get(key) ?? [])].sort();
    const dbItems = [...(dbIncomeItemsByMapping.get(key) ?? [])].sort();
    if (!sourceTotal || !dbTotal || !incomeTotalsEqual(sourceTotal, dbTotal) ||
        canonicalJson(sourceItems) !== canonicalJson(dbItems)) {
      addFailure(result, "income_component_mismatch", `Income source and SQLite components do not tie for ${key.replace("\u0000", "/")}.`, ["sources/income", "sqlite:income_items"]);
      incomeFailed = true;
    }
  }
  for (const [key, total] of dbIncomeByMapping) {
    const [sourceId, account] = key.split("\u0000");
    const inflows = ledger.filter((row) => row.source_id === sourceId && row.account === account && row.direction === "inflow");
    if (!inflows.length) {
      addFailure(result, "income_deposit_missing", `Mapped income has no ledger inflow for source ${sourceId} account ${account}.`, ["sqlite:income_items", "sqlite:ledger_transactions"]);
      incomeFailed = true;
      continue;
    }
    const ledgerNet = inflows.reduce((sum, row) => sum + signedCents(row.amount, row.direction, `ledger ${row.tx_id} amount`), 0n);
    if (total.net_deposit_cents !== ledgerNet || total.count !== inflows.length) {
      addFailure(result, "income_deposit_mismatch", `Mapped income deposits do not tie for source ${sourceId} account ${account}.`, [`sqlite:income_items`, `sqlite:ledger_transactions`]);
      incomeFailed = true;
    }
  }
  const incomeApplicable = incomeSources.length > 0 || incomeRows.length > 0;
  result.checks.push(check("income.tieout", !incomeApplicable ? "not_applicable" : incomeFailed ? "failed" : "matched", incomeApplicable ? "blocker" : "none", {
    equation: "gross_receipts - refunds - fees = net_deposit",
    income_source_count: incomeSources.length,
    source_components: serializeIncomeTotals(sourceIncomeTotal),
  }, {
    income_item_count: incomeRows.length,
    income_components: serializeIncomeTotals(dbIncomeTotal),
  }, {
    blocker_count: result.blockers.filter((item) => item.code.startsWith("income_") || item.code === "missing_income_items").length,
    gross_receipts_cents: (dbIncomeTotal.gross_receipts_cents - sourceIncomeTotal.gross_receipts_cents).toString(),
    refunds_cents: (dbIncomeTotal.refunds_cents - sourceIncomeTotal.refunds_cents).toString(),
    fees_cents: (dbIncomeTotal.fees_cents - sourceIncomeTotal.fees_cents).toString(),
    net_deposit_cents: (dbIncomeTotal.net_deposit_cents - sourceIncomeTotal.net_deposit_cents).toString(),
  }, [...relevantIncomeSources.map((source) => source.path), "sqlite:income_items", "sqlite:ledger_transactions"], !incomeApplicable ? "No income sources or income records exist; this check is not applicable." : incomeFailed ? "Income component or deposit tie-out failed." : "Income source components, DB equations, and explicit deposit mappings tie."));

  let taskInfo = { exists: false, hasContent: false, ids: new Set(), batches: new Map(), tasks: [], errors: [] };
  let proposalInfo = { exists: false, hasContent: false, ids: new Set(), outcomes: new Map(), errors: [] };
  let proposalFailed = false;
  try {
    taskInfo = await taskTransactionIds(context.work);
    for (const message of taskInfo.errors) addFailure(result, "proposal_task_malformed", message, ["work/classification_tasks.jsonl"]);
    proposalFailed ||= taskInfo.errors.length > 0;
  } catch (error) {
    addFailure(result, "proposal_task_malformed", error.message, ["work/classification_tasks.jsonl"]);
    proposalFailed = true;
  }
  try {
    const classificationContext = await resolveClassificationProject(context.project, context.taxYear);
    const canonicalTasks = reconstructClassificationTasks(db, classificationContext, {
      includePersistedProposals: true,
    });
    if (canonicalJson(taskInfo.tasks) !== canonicalJson(canonicalTasks)) {
      addFailure(result, "task_provenance_mismatch", "classification_tasks.jsonl does not match canonical tasks reconstructed from current SQLite facts, source hashes, profile, taxonomy, controls, and grounding.", ["work/classification_tasks.jsonl", "sqlite:ledger_transactions", "sqlite:source_documents", "sqlite:grounding_rules"]);
      proposalFailed = true;
    }
  } catch (error) {
    addFailure(result, "task_provenance_mismatch", `Unable to reconstruct canonical classification tasks: ${error.message}`, ["work/classification_tasks.jsonl", "sqlite:ledger_transactions", "sqlite:source_documents", "sqlite:grounding_rules"]);
    proposalFailed = true;
  }
  try {
    proposalInfo = await proposalTransactionIds(context.work, taskInfo);
    for (const message of proposalInfo.errors) addFailure(result, "proposal_artifact_malformed", message, ["work/classification_proposals.jsonl"]);
    proposalFailed ||= proposalInfo.errors.length > 0;
  } catch (error) {
    addFailure(result, "proposal_artifact_malformed", error.message, ["work/classification_proposals.jsonl"]);
    proposalFailed = true;
  }
  const proposals = db.prepare(`SELECT p.*, t.amount AS transaction_amount,
    c.prelim_category AS applied_category,
    c.schedule_c_line_staging AS applied_schedule_line,
    c.business_use_pct AS applied_business_use_pct,
    c.deductible_staging_amount AS applied_deductible_amount,
    c.personal_amount AS applied_personal_amount,
    c.grounding_id AS applied_grounding_id,
    c.review_status AS applied_review_status
    FROM classification_proposals p
    JOIN ledger_transactions t ON t.tx_id = p.tx_id JOIN source_documents s ON s.source_id = t.source_id
    LEFT JOIN expense_classifications c ON c.tx_id = p.tx_id WHERE s.tax_year = ?`).all(context.taxYear);
  const proposalsRequired = proposalFailed || taskInfo.hasContent || proposalInfo.hasContent || taskInfo.errors.length > 0 || proposalInfo.errors.length > 0 || proposals.length > 0;
  if (proposalsRequired) {
    try {
      const validationText = await optionalRegularText(join(context.work, "classification_proposal_validation.json"), "classification_proposal_validation.json");
      if (validationText === null) throw new Error("classification_proposal_validation.json is missing");
      const validation = parseJson(validationText, "classification_proposal_validation.json");
      if (!object(validation) || validation.status !== "passed" || validation.taxYear !== context.taxYear) {
        throw new Error("classification_proposal_validation.json must be a passed standalone run for the project tax year");
      }
    } catch (error) {
      addFailure(result, "proposal_validation_not_passed", error.message, ["work/classification_proposal_validation.json"]);
      proposalFailed = true;
    }
    const persistedIds = new Set(proposals.map((proposal) => proposal.tx_id));
    for (const txId of taskInfo.ids) if (!persistedIds.has(txId)) {
      addFailure(result, "proposal_outcome_missing", `Task transaction ${txId} has no persisted proposal outcome.`, ["work/classification_tasks.jsonl", `sqlite:ledger_transactions:${txId}`]);
      proposalFailed = true;
    }
    for (const txId of proposalInfo.ids) if (!persistedIds.has(txId)) {
      addFailure(result, "proposal_artifact_mismatch", `Proposal artifact transaction ${txId} has no persisted outcome.`, ["work/classification_proposals.jsonl", `sqlite:ledger_transactions:${txId}`]);
      proposalFailed = true;
    }
    for (const txId of persistedIds) if (!proposalInfo.ids.has(txId)) {
      addFailure(result, "proposal_artifact_mismatch", `Persisted proposal transaction ${txId} is absent from the current proposal artifact.`, ["work/classification_proposals.jsonl", `sqlite:ledger_transactions:${txId}`]);
      proposalFailed = true;
    }
    for (const proposal of proposals) {
      const artifact = proposalInfo.outcomes.get(proposal.tx_id);
      if (artifact) {
        let storedContext = null;
        try { storedContext = JSON.parse(proposal.model_context); } catch {}
        const matches =
          proposal.batch_id === artifact.batch_id &&
          proposal.task_digest === artifact.task_digest &&
          proposal.proposed_category === artifact.proposed_category &&
          proposal.proposed_business_use_pct === artifact.proposed_business_use_pct &&
          proposal.confidence === artifact.confidence &&
          proposal.grounding_id === artifact.grounding_id &&
          proposal.reason === artifact.reason &&
          proposal.needs_user_question === (artifact.needs_user_question ? 1 : 0) &&
          proposal.question === artifact.question &&
          canonicalJson(storedContext) === canonicalJson(artifact.model_context);
        if (!matches) {
          addFailure(result, "proposal_content_mismatch", `Persisted proposal content differs from the current artifact for ${proposal.tx_id}.`, ["work/classification_proposals.jsonl", `sqlite:classification_proposals:${proposal.proposal_id}`]);
          proposalFailed = true;
        }
      }
      if (proposal.status === "accepted" && proposal.applied_review_status !== "Accepted") {
        addFailure(result, "accepted_proposal_not_classified", `Accepted proposal for ${proposal.tx_id} does not have an Accepted classification.`, [`sqlite:classification_proposals:${proposal.proposal_id}`]);
        proposalFailed = true;
      }
      if (proposal.status === "accepted") {
        if (!CLASSIFICATION_CATEGORIES.includes(proposal.proposed_category) ||
            proposal.proposed_category === "Other / CPA classify" ||
            expectedScheduleLine(proposal.proposed_category) === "CPA classify") {
          addFailure(result, "accepted_proposal_category_invalid", `Accepted proposal for ${proposal.tx_id} is outside the closed filing taxonomy.`, [`sqlite:classification_proposals:${proposal.proposal_id}`]);
          proposalFailed = true;
        }
        try {
          const transactionCents = sqliteCents(proposal.transaction_amount, `proposal ${proposal.proposal_id} transaction amount`);
          const expectedDeductible = allocatedCents(transactionCents, proposal.proposed_business_use_pct, `proposal ${proposal.proposal_id}`);
          const expectedPersonal = transactionCents - expectedDeductible;
          const appliedDeductible = sqliteCents(proposal.applied_deductible_amount, `classification ${proposal.tx_id} deductible`);
          const appliedPersonal = sqliteCents(proposal.applied_personal_amount, `classification ${proposal.tx_id} personal`);
          const matchesApplied =
            proposal.applied_review_status === "Accepted" &&
            proposal.applied_category === proposal.proposed_category &&
            proposal.applied_business_use_pct === proposal.proposed_business_use_pct &&
            proposal.applied_schedule_line === expectedScheduleLine(proposal.proposed_category) &&
            proposal.applied_grounding_id === proposal.grounding_id &&
            appliedDeductible === expectedDeductible &&
            appliedPersonal === expectedPersonal;
          if (!matchesApplied) {
            addFailure(result, "accepted_proposal_classification_mismatch", `Accepted proposal for ${proposal.tx_id} does not exactly match the applied classification.`, [`sqlite:classification_proposals:${proposal.proposal_id}`, `sqlite:expense_classifications:${proposal.tx_id}`]);
            proposalFailed = true;
          }
        } catch (error) {
          addFailure(result, "accepted_proposal_classification_mismatch", error.message, [`sqlite:classification_proposals:${proposal.proposal_id}`, `sqlite:expense_classifications:${proposal.tx_id}`]);
          proposalFailed = true;
        }
      }
      if (proposal.status === "review-routed" && proposal.applied_review_status === "Accepted") {
        addFailure(result, "review_routed_classification_accepted", `Review-routed proposal for ${proposal.tx_id} has an Accepted classification.`, [`sqlite:classification_proposals:${proposal.proposal_id}`, `sqlite:expense_classifications:${proposal.tx_id}`]);
        proposalFailed = true;
      }
      if (proposal.status === "review-routed" && !db.prepare("SELECT 1 FROM review_items WHERE object_type = 'classification_proposal' AND object_id = ?").get(proposal.tx_id)) {
        addFailure(result, "proposal_review_missing", `Review-routed proposal for ${proposal.tx_id} has no persisted review outcome.`, [`sqlite:classification_proposals:${proposal.proposal_id}`]);
        proposalFailed = true;
      }
    }
  }
  result.checks.push(check("proposals.committed", proposalsRequired ? proposalFailed ? "failed" : "matched" : "not_applicable", proposalsRequired ? "blocker" : "none", { standalone_validation_status: proposalsRequired ? "passed" : "not_required", task_outcomes: taskInfo.ids.size, proposal_artifact_outcomes: proposalInfo.ids.size }, { persisted_proposals: proposals.length }, { missing_outcomes: [...new Set([...taskInfo.ids, ...proposalInfo.ids])].filter((id) => !proposals.some((proposal) => proposal.tx_id === id)).length }, ["work/classification_tasks.jsonl", "work/classification_proposals.jsonl", "work/classification_proposal_validation.json", "sqlite:classification_proposals"], proposalsRequired ? proposalFailed ? "Proposal validation or persisted outcomes failed." : "Proposal validation is committed and outcomes are consistent." : "No task or proposal artifacts require validation."));

  const acceptedClassifications = details.filter((row) => row.review_status === "Accepted");
  const acceptedProposals = proposals.filter((row) => row.status === "accepted");
  let groundingFailed = false;
  for (const claim of [...acceptedClassifications.map((row) => ({ category: row.prelim_category, groundingId: row.grounding_id, ref: `sqlite:expense_classifications:${row.tx_id}` })), ...acceptedProposals.map((row) => ({ category: row.proposed_category, groundingId: row.grounding_id, ref: `sqlite:classification_proposals:${row.proposal_id}` }))]) {
    const grounding = db.prepare("SELECT * FROM grounding_rules WHERE grounding_id = ?").get(claim.groundingId);
    if (!grounding) {
      addFailure(result, "accepted_grounding_missing", `Accepted claim references missing grounding ${claim.groundingId}.`, [claim.ref]);
      groundingFailed = true;
      continue;
    }
    if (grounding.tax_year !== 0 && grounding.tax_year !== context.taxYear) {
      addFailure(result, "accepted_grounding_wrong_year", `Accepted claim grounding ${claim.groundingId} is for tax year ${grounding.tax_year}.`, [claim.ref, `sqlite:grounding_rules:${claim.groundingId}`]);
      groundingFailed = true;
    }
    if (grounding.rule_area !== expectedRuleArea(claim.category) || !String(grounding.source_url).startsWith("https://www.irs.gov/")) {
      addFailure(result, "accepted_grounding_mismatch", `Accepted claim grounding ${claim.groundingId} does not match category/rule area or IRS URL.`, [claim.ref, `sqlite:grounding_rules:${claim.groundingId}`]);
      groundingFailed = true;
    }
    if (!FRESH_STATUSES.has(String(grounding.freshness_status).toLowerCase())) {
      addFailure(result, "accepted_grounding_stale", `Accepted claim grounding ${claim.groundingId} is not fresh.`, [claim.ref, `sqlite:grounding_rules:${claim.groundingId}`]);
      groundingFailed = true;
    }
  }
  result.checks.push(check("grounding.accepted", groundingFailed ? "failed" : "matched", "blocker", { accepted_claims_grounded: acceptedClassifications.length + acceptedProposals.length, tax_year: context.taxYear, freshness: [...FRESH_STATUSES] }, { accepted_classifications: acceptedClassifications.length, accepted_proposals: acceptedProposals.length }, { invalid_claims: result.blockers.filter((item) => item.code.startsWith("accepted_grounding_")).length }, ["sqlite:expense_classifications", "sqlite:classification_proposals", "sqlite:grounding_rules"], groundingFailed ? "One or more Accepted claims lack current matching IRS grounding." : "Every Accepted claim has matching, current IRS grounding."));

  const sourceGrand = { count: sourceRows.length, amount_cents: sourceRows.reduce((sum, row) => sum + row.signed_cents, 0n) };
  const ledgerGrandPathOne = { count: ledger.length, amount_cents: ledger.reduce((sum, row) => sum + signedCents(row.amount, row.direction, `ledger ${row.tx_id} amount`), 0n) };
  const ledgerGlobalRows = db.prepare(`SELECT /* validation_global_detail_path */
      t.tx_id, t.direction, t.amount
    FROM ledger_transactions t JOIN source_documents s ON s.source_id = t.source_id
    WHERE s.tax_year = ? ORDER BY t.direction, t.tx_id`).all(context.taxYear);
  const ledgerGrandPathTwo = ledgerGlobalRows.reduce((total, row) => ({
    count: total.count + 1,
    amount_cents: total.amount_cents + signedCents(row.amount, row.direction, `SQL detail ${row.tx_id}`),
  }), { count: 0, amount_cents: 0n });
  const globalMatch = sourceGrand.count === ledgerGrandPathOne.count &&
    sourceGrand.amount_cents === ledgerGrandPathOne.amount_cents &&
    sourceGrand.count === ledgerGrandPathTwo.count &&
    sourceGrand.amount_cents === ledgerGrandPathTwo.amount_cents;
  if (!globalMatch) addFailure(result, "global_ledger_mismatch", "Raw source grand total/count does not equal both SQLite ledger pathways.", ["sources/*", "sqlite:ledger_transactions"]);
  result.checks.push(check("ledger.global", globalMatch ? "matched" : "failed", "blocker", serializeAggregate(sourceGrand), {
    ledger_detail: serializeAggregate(ledgerGrandPathOne),
    ledger_sql_detail: serializeAggregate(ledgerGrandPathTwo),
  }, {
    count: ledgerGrandPathOne.count - sourceGrand.count,
    amount_cents: (ledgerGrandPathOne.amount_cents - sourceGrand.amount_cents).toString(),
  }, ["sources/*", "sqlite:ledger_transactions"], globalMatch ? "Raw source and both independently queried SQLite detail pathways tie globally." : "Global ledger tie-out failed."));

  const openReviews = db.prepare("SELECT * FROM review_items WHERE status = 'open' ORDER BY review_id").all();
  const acceptedIds = new Set(acceptedClassifications.map((row) => row.tx_id));
  for (const review of openReviews) {
    if (acceptedIds.has(review.object_id) && ["transaction", "classification", "classification_proposal"].includes(review.object_type)) {
      addFailure(result, "accepted_with_open_review", `Accepted transaction ${review.object_id} still has open review ${review.review_id}.`, [`sqlite:review_items:${review.review_id}`, `sqlite:expense_classifications:${review.object_id}`]);
    } else result.warnings.push(warning("open_review", `Open ${review.owner} review ${review.review_id}: ${review.reason}`, [`sqlite:review_items:${review.review_id}`]));
  }
  result.checks.push(check("reviews.open", result.blockers.some((item) => item.code === "accepted_with_open_review") ? "failed" : openReviews.length ? "warning" : "matched", openReviews.length ? "warning" : "none", { accepted_claims_have_open_reviews: 0 }, { open_reviews: openReviews.length }, { accepted_claims_with_open_reviews: result.blockers.filter((item) => item.code === "accepted_with_open_review").length }, ["sqlite:review_items", "sqlite:expense_classifications"], openReviews.length ? "Open reviews are surfaced; Accepted claims with open reviews fail closed." : "No open review items remain."));

  const checksById = new Map(result.checks.map((item) => [item.check_id, item]));
  for (const blocker of result.blockers) {
    blocker.check_id = blocker.check_id ?? BLOCKER_CHECK_BY_CODE[blocker.code];
    if (!blocker.check_id || checksById.get(blocker.check_id)?.status !== "failed") {
      throw new Error(`Blocker ${blocker.code} is not mapped to a failed validation check`);
    }
  }
  result.status = result.blockers.length ? "failed" : "passed";
  const runDigest = createHash("sha256").update(JSON.stringify({
    taxYear: context.taxYear,
    generatedAt,
    nonce: randomUUID(),
    inventory: inventory.map((source) => [source.path, source.hash, source.size]),
    checks: result.checks.map((item) => [item.check_id, item.status]),
  })).digest("hex").slice(0, 16);
  result.run_id = `validation_${context.taxYear}_${runDigest}`;
  const ordered = {
    run_id: result.run_id,
    tax_year: result.tax_year,
    generated_at: result.generated_at,
    status: result.status,
    blockers: result.blockers,
    warnings: result.warnings,
    checks: result.checks,
  };
  await publishReports(context.work, ordered, reportFault);
  return ordered;
}
