import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";
import { FileBlob, SpreadsheetFile } from "./xlsx.mjs";
import {
  classifyReviewRisk,
  createId,
  scheduleLineForCategory,
} from "./bookkeeping-schema.mjs";
import {
  GROUNDING_RULES,
  groundingForCategory,
} from "./irs-grounding.mjs";
import {
  insertAuditEvent,
  insertExpenseClassification,
  insertGroundingRules,
  insertLedgerTransaction,
  insertReviewItem,
  insertSourceDocument,
} from "./sqlite-store.mjs";

const DAY_MS = 86_400_000;
const ALLOWED_SOURCE_KINDS = new Set(["bank", "cards", "income", "tax_forms"]);
const ALLOWED_EXTENSIONS = new Set([".csv", ".xlsx"]);
const REQUIRED_HEADERS = Object.freeze(["date", "amount", "account", "payee", "direction"]);
const RECEIPT_REASON = "Receipt or invoice is missing and must be reviewed before filing.";
const MISSING_CATEGORY_REASON =
  'Category is missing from the source; "Other / CPA classify" is a system staging state, not a source fact.';
const UNKNOWN_BUSINESS_USE_REASON =
  "Business-use percentage is unknown; 0% is a fail-closed staging value, not a user-provided fact.";
const INFLOW_REASON =
  "Inflow requires review for income, refund, or transfer classification; no expense deduction is staged.";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
// Structured imports target small-business ledgers, not aggregate banking rails.
const MAX_ABS_AMOUNT = 1_000_000_000;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_CSV_COLUMNS = 100;
const MAX_CSV_FIELD_LENGTH = 100_000;
const MAX_CSV_DATA_ROWS = 100_000;
const MAX_XLSX_ZIP_ENTRIES = 1_000;
const MAX_XLSX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const MAX_WORKBOOK_SHEETS = 20;
const MAX_WORKSHEET_ROWS = 100_001;
const MAX_WORKSHEET_COLUMNS = 100;
const MAX_WORKBOOK_CELLS = 1_000_000;

export function isoDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number") {
    const epoch = Date.UTC(1899, 11, 30);
    return new Date(epoch + value * DAY_MS).toISOString().slice(0, 10);
  }
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) {
    return isoDate(Number(value));
  }
  if (typeof value === "string" && value.includes("T")) return value.slice(0, 10);
  return String(value);
}

function parseJson(contents, label) {
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function validTaxYear(value) {
  return Number.isInteger(value) && value >= 2000 && value <= 2100;
}

async function resolveTaxYear(project, explicitTaxYear) {
  if (explicitTaxYear !== undefined && explicitTaxYear !== null && !validTaxYear(explicitTaxYear)) {
    throw new Error("Explicit tax year must be an integer from 2000 through 2100");
  }
  const profilePath = resolve(project, "profile", "business-profile.json");
  let profileContents;
  try {
    profileContents = await readFile(profilePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" && explicitTaxYear !== undefined && explicitTaxYear !== null) {
      return explicitTaxYear;
    }
    if (error.code === "ENOENT") {
      throw new Error("A valid business-profile.json is required when taxYear is not explicit");
    }
    throw error;
  }
  const profile = parseJson(profileContents, "business-profile.json");
  if (
    profile === null ||
    typeof profile !== "object" ||
    Array.isArray(profile) ||
    !validTaxYear(profile.taxYear)
  ) {
    throw new Error("business-profile.json must contain a valid integer taxYear from 2000 through 2100");
  }
  if (explicitTaxYear !== undefined && explicitTaxYear !== null) {
    if (explicitTaxYear !== profile.taxYear) {
      throw new Error(
        `Explicit tax year ${explicitTaxYear} does not match business profile tax year ${profile.taxYear}`
      );
    }
  }
  return explicitTaxYear ?? profile.taxYear;
}

function validateInventory(inventory) {
  if (
    inventory === null ||
    typeof inventory !== "object" ||
    Array.isArray(inventory) ||
    !Array.isArray(inventory.sources)
  ) {
    throw new Error("Malformed source_inventory.json: expected an object with a sources array");
  }
  const paths = new Set();
  for (const [index, source] of inventory.sources.entries()) {
    if (
      source === null ||
      typeof source !== "object" ||
      Array.isArray(source) ||
      typeof source.path !== "string" ||
      typeof source.hash !== "string" ||
      !/^[a-f0-9]{64}$/i.test(source.hash) ||
      typeof source.numericEligible !== "boolean"
    ) {
      throw new Error(`Malformed source_inventory.json source record at index ${index}`);
    }
    const normalizedPath = source.path.replaceAll("\\", "/");
    if (paths.has(normalizedPath)) {
      throw new Error(`Duplicate inventory path: ${normalizedPath}`);
    }
    paths.add(normalizedPath);
  }
}

function inventorySourceDetails(path) {
  const normalized = path.replaceAll("\\", "/").normalize("NFC");
  const parts = normalized.split("/");
  const extension = extname(normalized).toLowerCase();
  const kind = parts[1];
  if (
    parts.length < 3 ||
    parts[0] !== "sources" ||
    !ALLOWED_SOURCE_KINDS.has(kind) ||
    !ALLOWED_EXTENSIONS.has(extension) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Inventory path is not an allowed structured source: ${path}`);
  }
  const nameParts = parts.slice(2);
  nameParts[nameParts.length - 1] = basename(nameParts.at(-1), extension);
  return { normalized, kind, extension, stableName: nameParts.join("_") };
}

function compactDigest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

async function inspectSourceAncestors(project, details, expected) {
  const ancestorPaths = [resolve(project)];
  let current = resolve(project);
  for (const part of details.normalized.split("/").slice(0, -1)) {
    current = resolve(current, part);
    ancestorPaths.push(current);
  }
  const ancestors = [];
  for (const [index, path] of ancestorPaths.entries()) {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      throw new Error(`Source ancestor cannot be a symbolic link: ${path}`);
    }
    if (!entry.isDirectory()) throw new Error(`Source ancestor must be a directory: ${path}`);
    const previous = expected?.ancestors[index];
    if (previous && (previous.dev !== entry.dev || previous.ino !== entry.ino)) {
      throw new Error(`Source ancestor changed during read: ${path}`);
    }
    ancestors.push({ path, dev: entry.dev, ino: entry.ino });
  }
  const canonicalProject = await realpath(ancestorPaths[0]);
  const canonicalSources = await realpath(ancestorPaths[1]);
  const canonicalParent = await realpath(ancestorPaths.at(-1));
  if (expected && canonicalParent !== expected.canonicalParent) {
    throw new Error(`Source canonical parent changed during read: ${details.normalized}`);
  }
  return { ancestors, canonicalProject, canonicalSources, canonicalParent };
}

async function readVerifiedSource(project, source) {
  const details = inventorySourceDetails(source.path);
  const ancestorBefore = await inspectSourceAncestors(project, details);
  const projectRoot = ancestorBefore.canonicalProject;
  const sourcesRoot = ancestorBefore.canonicalSources;
  const sourcePath = resolve(projectRoot, ...details.normalized.split("/"));
  if (sourcePath !== sourcesRoot && !sourcePath.startsWith(`${sourcesRoot}${sep}`)) {
    throw new Error(`Inventory path escapes the project sources directory: ${source.path}`);
  }
  const parentPath = ancestorBefore.canonicalParent;
  if (parentPath !== sourcesRoot && !parentPath.startsWith(`${sourcesRoot}${sep}`)) {
    throw new Error(`Structured source parent resolves outside project sources: ${source.path}`);
  }
  const pathBefore = await lstat(sourcePath);
  if (pathBefore.isSymbolicLink() || !pathBefore.isFile()) {
    throw new Error(`Structured source must be a regular non-symbolic-link file: ${source.path}`);
  }
  let handle;
  let bytes;
  try {
    // Node has no openat(dirfd) here: ancestor checks detect static links and many swaps,
    // but they are not atomic against a privileged concurrent directory replacement.
    handle = await open(sourcePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const handleBefore = await handle.stat();
    if (!handleBefore.isFile()) {
      throw new Error(`Structured source must be a regular file: ${source.path}`);
    }
    if (handleBefore.size > MAX_SOURCE_BYTES) {
      throw new Error(`Structured source byte limit is 50 MB: ${source.path}`);
    }
    if (pathBefore.dev !== handleBefore.dev || pathBefore.ino !== handleBefore.ino) {
      throw new Error(`Source path changed before read: ${source.path}`);
    }
    bytes = await handle.readFile();
    const handleAfter = await handle.stat();
    await inspectSourceAncestors(project, details, ancestorBefore);
    const pathAfter = await lstat(sourcePath);
    const identityChanged =
      handleBefore.dev !== handleAfter.dev ||
      handleBefore.ino !== handleAfter.ino ||
      handleBefore.size !== handleAfter.size ||
      handleBefore.mtimeMs !== handleAfter.mtimeMs ||
      pathAfter.isSymbolicLink() ||
      pathAfter.dev !== handleAfter.dev ||
      pathAfter.ino !== handleAfter.ino;
    if (identityChanged) throw new Error(`Source path changed during read: ${source.path}`);
  } finally {
    await handle?.close();
  }
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash.toLowerCase() !== source.hash.toLowerCase()) {
    throw new Error(`SHA-256 mismatch for ${source.path}: inventory ${source.hash}, current ${actualHash}`);
  }
  return { ...details, path: details.normalized, bytes, hash: actualHash };
}

function parseCsv(text, sourcePath) {
  const rows = [];
  let fields = [];
  let field = "";
  let state = "field-start";
  let line = 1;
  let rowStart = 1;

  function finishField() {
    if (fields.length >= MAX_CSV_COLUMNS) {
      throw new Error(`CSV column limit is ${MAX_CSV_COLUMNS} in ${sourcePath} line ${rowStart}`);
    }
    fields.push(field);
    field = "";
  }
  function appendToField(value) {
    if (field.length + value.length > MAX_CSV_FIELD_LENGTH) {
      throw new Error(
        `CSV field length limit is ${MAX_CSV_FIELD_LENGTH} in ${sourcePath} line ${line}`
      );
    }
    field += value;
  }
  function finishRow() {
    finishField();
    if (fields.some((value) => value !== "")) {
      if (rows.length >= MAX_CSV_DATA_ROWS + 1) {
        throw new Error(`CSV data row limit is ${MAX_CSV_DATA_ROWS} in ${sourcePath}`);
      }
      rows.push({ values: fields, rowNumber: rowStart });
    }
    fields = [];
    rowStart = line + 1;
  }

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (state === "quoted") {
      if (character === '"' && text[index + 1] === '"') {
        appendToField('"');
        index += 1;
      } else if (character === '"') {
        state = "after-quote";
      } else {
        appendToField(character);
        if (character === "\n") line += 1;
      }
      continue;
    }

    if (state === "after-quote") {
      if (character === ",") {
        finishField();
        state = "field-start";
      } else if (character === "\n" || character === "\r") {
        finishRow();
        if (character === "\r" && text[index + 1] === "\n") index += 1;
        line += 1;
        state = "field-start";
      } else {
        throw new Error(
          `Malformed CSV with character after closing quote in ${sourcePath} line ${line}`
        );
      }
      continue;
    }

    if (character === '"') {
      if (state === "unquoted") {
        throw new Error(`Malformed CSV with quote in unquoted field in ${sourcePath} line ${line}`);
      }
      state = "quoted";
    } else if (character === ",") {
      finishField();
      state = "field-start";
    } else if (character === "\n" || character === "\r") {
      finishRow();
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      line += 1;
      state = "field-start";
    } else {
      appendToField(character);
      state = "unquoted";
    }
  }
  if (state === "quoted") {
    throw new Error(`Malformed CSV with an unterminated quoted field: ${sourcePath}`);
  }
  if (state !== "field-start" || field !== "" || fields.length > 0) finishRow();
  return rows;
}

function assertSafeXlsxZip(bytes, sourcePath) {
  const endSignature = 0x06054b50;
  const centralSignature = 0x02014b50;
  const localSignature = 0x04034b50;
  const minimumEndOffset = Math.max(0, bytes.length - 65_557);
  let endOffset = -1;
  for (let offset = bytes.length - 22; offset >= minimumEndOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) === endSignature) {
      const commentLength = bytes.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === bytes.length) {
        endOffset = offset;
        break;
      }
    }
  }
  if (endOffset < 0) throw new Error(`Malformed XLSX ZIP central directory: ${sourcePath}`);

  const diskNumber = bytes.readUInt16LE(endOffset + 4);
  const centralDisk = bytes.readUInt16LE(endOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(endOffset + 8);
  const entryCount = bytes.readUInt16LE(endOffset + 10);
  const centralSize = bytes.readUInt32LE(endOffset + 12);
  const centralOffset = bytes.readUInt32LE(endOffset + 16);
  if (
    diskNumber !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff ||
    centralOffset > endOffset ||
    centralSize > endOffset - centralOffset
  ) {
    throw new Error(`Malformed or unsupported XLSX ZIP central directory: ${sourcePath}`);
  }
  if (entryCount > MAX_XLSX_ZIP_ENTRIES) {
    throw new Error(`XLSX ZIP entry count limit is ${MAX_XLSX_ZIP_ENTRIES}: ${sourcePath}`);
  }

  const centralEnd = centralOffset + centralSize;
  let offset = centralOffset;
  let totalUncompressed = 0;
  let worksheetEntryCount = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > centralEnd || bytes.readUInt32LE(offset) !== centralSignature) {
      throw new Error(`Malformed XLSX ZIP central directory entry: ${sourcePath}`);
    }
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const startDisk = bytes.readUInt16LE(offset + 34);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      startDisk !== 0 ||
      entryEnd > centralEnd ||
      localOffset > centralOffset - 30 ||
      bytes.readUInt32LE(localOffset) !== localSignature
    ) {
      throw new Error(`Malformed or unsupported XLSX ZIP entry: ${sourcePath}`);
    }
    const entryName = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (/^xl\/worksheets\/[^/]+\.xml$/i.test(entryName)) {
      worksheetEntryCount += 1;
      if (worksheetEntryCount > MAX_WORKBOOK_SHEETS) {
        throw new Error(
          `XLSX worksheet entry limit is ${MAX_WORKBOOK_SHEETS}: ${sourcePath}`
        );
      }
    }
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset > centralOffset || compressedSize > centralOffset - dataOffset) {
      throw new Error(`Malformed XLSX ZIP local entry bounds: ${sourcePath}`);
    }
    totalUncompressed += uncompressedSize;
    if (
      uncompressedSize > MAX_XLSX_UNCOMPRESSED_BYTES ||
      totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES
    ) {
      throw new Error(
        `XLSX ZIP uncompressed size limit is ${MAX_XLSX_UNCOMPRESSED_BYTES} bytes: ${sourcePath}`
      );
    }
    offset = entryEnd;
  }
  if (offset !== centralEnd) {
    throw new Error(`Malformed XLSX ZIP central directory bounds: ${sourcePath}`);
  }
  return { entryCount, worksheetEntryCount };
}

function canonicalHeader(value) {
  const header = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const aliases = {
    transaction_date: "date",
    posting_date: "post_date",
    description: "payee",
    merchant: "payee",
    tax_category: "category",
    business_use: "business_use_pct",
    receipt: "receipt_status",
    flow: "direction",
    flow_direction: "direction",
    transaction_direction: "direction",
  };
  return aliases[header] ?? header;
}

function rowsFromValues(values, sourcePath, sheetName = "") {
  if (!Array.isArray(values) || values.length < 2 || !Array.isArray(values[0])) return null;
  const headers = values[0].map(canonicalHeader);
  if (!REQUIRED_HEADERS.every((header) => headers.includes(header))) return null;
  const seen = new Set();
  for (const header of headers.filter(Boolean)) {
    if (seen.has(header)) throw new Error(`Duplicate transaction header ${header} in ${sourcePath}`);
    seen.add(header);
  }
  return values.slice(1).map((row, index) => ({
    rowNumber: index + 2,
    sheetName,
    record: Object.fromEntries(headers.map((header, column) => [header, row[column]])),
  }));
}

async function parseSourceRows(source) {
  if (source.extension === ".csv") {
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
    } catch {
      throw new Error(`Malformed UTF-8 in structured CSV source ${source.path}`);
    }
    const parsed = parseCsv(text, source.path);
    if (parsed.length < 2) throw new Error(`Unsupported CSV shape in ${source.path}`);
    const headers = parsed[0].values.map(canonicalHeader);
    if (!REQUIRED_HEADERS.every((header) => headers.includes(header))) {
      throw new Error(`Missing required transaction headers in ${source.path}: ${REQUIRED_HEADERS.join(", ")}`);
    }
    const seen = new Set();
    for (const header of headers.filter(Boolean)) {
      if (seen.has(header)) throw new Error(`Duplicate transaction header ${header} in ${source.path}`);
      seen.add(header);
    }
    return parsed.slice(1).map((row) => {
      if (row.values.length !== headers.length) {
        throw new Error(
          `CSV row width mismatch in ${source.path} row ${row.rowNumber}: ` +
          `expected ${headers.length} fields, received ${row.values.length}`
        );
      }
      return {
        rowNumber: row.rowNumber,
        sheetName: "",
        record: Object.fromEntries(headers.map((header, column) => [header, row.values[column]])),
      };
    });
  }

  assertSafeXlsxZip(source.bytes, source.path);
  let workbook;
  try {
    workbook = await SpreadsheetFile.importXlsx(new FileBlob(source.bytes, XLSX_MIME));
  } catch (error) {
    throw new Error(`Unable to parse workbook ${source.path}: ${error.message}`);
  }
  if (workbook.worksheets.items.length > MAX_WORKBOOK_SHEETS) {
    throw new Error(`Workbook sheet limit is ${MAX_WORKBOOK_SHEETS} in ${source.path}`);
  }
  const matchingSheets = [];
  let workbookCells = 0;
  for (const sheet of workbook.worksheets.items) {
    const usedRange = sheet.getUsedRange();
    if (!usedRange) continue;
    const rowCount = usedRange.rowCount;
    const columnCount = usedRange.columnCount;
    if (rowCount > MAX_WORKSHEET_ROWS) {
      throw new Error(`XLSX worksheet row limit is ${MAX_WORKSHEET_ROWS} in ${source.path}`);
    }
    if (columnCount > MAX_WORKSHEET_COLUMNS) {
      throw new Error(`XLSX worksheet column limit is ${MAX_WORKSHEET_COLUMNS} in ${source.path}`);
    }
    workbookCells += rowCount * columnCount;
    if (workbookCells > MAX_WORKBOOK_CELLS) {
      throw new Error(`XLSX workbook cell limit is ${MAX_WORKBOOK_CELLS} in ${source.path}`);
    }
    const values = usedRange.values;
    const rows = rowsFromValues(values, source.path, sheet.name);
    if (rows) matchingSheets.push({ sheetName: sheet.name, rows });
  }
  if (matchingSheets.length === 0) {
    throw new Error(`Unsupported workbook shape in ${source.path}: no sheet has required transaction headers`);
  }
  const includeSheet = matchingSheets.length > 1;
  return matchingSheets.flatMap(({ rows }) =>
    rows.map((row) => ({ ...row, sheetName: includeSheet ? row.sheetName : "" }))
  );
}

function nonEmpty(value, field, source, rowNumber) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`Missing required transaction field ${field} in ${source.path} row ${rowNumber}`);
  }
  return String(value);
}

function validIsoDate(value, field, source, rowNumber) {
  const result = isoDate(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) {
    throw new Error(`Invalid ${field} in ${source.path} row ${rowNumber}: ${value}`);
  }
  const parsed = new Date(`${result}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== result) {
    throw new Error(`Invalid ${field} in ${source.path} row ${rowNumber}: ${value}`);
  }
  return result;
}

function numericValue(value, field, source, rowNumber, defaultValue) {
  if ((value === undefined || value === null || value === "") && defaultValue !== undefined) {
    return defaultValue;
  }
  const result = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(result)) {
    throw new Error(`Invalid ${field} in ${source.path} row ${rowNumber}: ${value}`);
  }
  return result;
}

function currencyAmount(value, source, rowNumber) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`Missing required transaction field amount in ${source.path} row ${rowNumber}`);
  }
  let result;
  if (typeof value === "number") {
    result = value;
    if (!Number.isFinite(result) || Math.abs(result * 100 - Math.round(result * 100)) > 1e-7) {
      throw new Error(`Invalid amount in ${source.path} row ${rowNumber}: ${value}`);
    }
  } else {
    const text = String(value).trim();
    if (!/^[+-]?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) {
      throw new Error(`Invalid amount in ${source.path} row ${rowNumber}: ${value}`);
    }
    result = Number(text);
  }
  if (!Number.isFinite(result) || Math.abs(result) > MAX_ABS_AMOUNT) {
    throw new Error(`Invalid amount in ${source.path} row ${rowNumber}: ${value}`);
  }
  return result;
}

function normalizedPayee(payee) {
  return payee
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function sourceLocation(source, row) {
  const sheet = row.sheetName ? `sheet=${encodeURIComponent(row.sheetName)}&` : "";
  return `${source.path}#${sheet}row=${row.rowNumber}`;
}

function buildTransaction(source, row, taxYear, sourceId) {
  const { record, rowNumber } = row;
  const transactionDate = validIsoDate(record.date, "date", source, rowNumber);
  const postDate = record.post_date === undefined || record.post_date === ""
    ? transactionDate
    : validIsoDate(record.post_date, "post_date", source, rowNumber);
  if (!transactionDate.startsWith(`${taxYear}-`)) {
    throw new Error(
      `transaction_date ${transactionDate} is outside tax year ${taxYear} in ${source.path} row ${rowNumber}`
    );
  }
  const followingJanuary = `${taxYear + 1}-01`;
  if (!postDate.startsWith(`${taxYear}-`) && !postDate.startsWith(followingJanuary)) {
    throw new Error(
      `post_date ${postDate} is outside tax year ${taxYear} (and not in the following January) in ${source.path} row ${rowNumber}`
    );
  }
  const amount = currencyAmount(record.amount, source, rowNumber);
  const account = nonEmpty(record.account, "account", source, rowNumber);
  const payee = nonEmpty(record.payee, "payee", source, rowNumber);
  const stablePayee = normalizedPayee(payee);
  if (!stablePayee) {
    throw new Error(`Transaction payee normalizes to empty in ${source.path} row ${rowNumber}`);
  }
  const categoryMissing = record.category === undefined || String(record.category).trim() === "";
  const category = categoryMissing
    ? "Other / CPA classify"
    : String(record.category);
  const businessUseMissing =
    record.business_use_pct === undefined ||
    record.business_use_pct === null ||
    String(record.business_use_pct).trim() === "";
  const businessUsePct = businessUseMissing
    ? 0
    : numericValue(record.business_use_pct, "business_use_pct", source, rowNumber);
  if (businessUsePct < 0 || businessUsePct > 100) {
    throw new Error(`Invalid business_use_pct in ${source.path} row ${rowNumber}: ${businessUsePct}`);
  }
  const direction = nonEmpty(record.direction, "direction", source, rowNumber).trim().toLowerCase();
  if (direction !== "inflow" && direction !== "outflow") {
    throw new Error(`Invalid direction in ${source.path} row ${rowNumber}: ${record.direction}`);
  }
  const location = sourceLocation(source, row);
  const txId = createId("tx", [
    taxYear,
    sourceId,
    account,
    transactionDate,
    stablePayee,
    rowNumber,
    compactDigest(location),
  ]);
  const grounding = groundingForCategory(category, taxYear);
  if (!grounding) throw new Error(`No grounding rule is available for ${source.path} row ${rowNumber}`);
  const risk = classifyReviewRisk({ taxCategory: category, businessUsePct, amount });
  const receiptMissing = /needs? receipt|missing/i.test(String(record.receipt_status ?? ""));
  const reviewReason = [
    risk.reason,
    direction === "inflow" ? INFLOW_REASON : "",
    categoryMissing ? MISSING_CATEGORY_REASON : "",
    businessUseMissing ? UNKNOWN_BUSINESS_USE_REASON : "",
    receiptMissing ? RECEIPT_REASON : "",
  ].filter(Boolean).join("; ");
  const requiresReview =
    direction === "inflow" || risk.requiresReview || businessUseMissing || receiptMissing;
  const stagedBusinessUsePct = direction === "inflow" ? 0 : businessUsePct;
  const deductibleAmount = direction === "inflow" ? 0 : amount * (businessUsePct / 100);

  return {
    source,
    tx: {
      txId,
      sourceId,
      sourceLocation: location,
      transactionDate,
      postDate,
      amount,
      direction,
      payee,
      memo: record.memo === undefined || record.memo === null ? "" : String(record.memo),
      account,
      normalizedPayee: stablePayee,
      duplicateGroupId: "",
      extractionConfidence: 1,
      externalRef:
        record.external_txn_id === undefined ||
        record.external_txn_id === null ||
        String(record.external_txn_id).trim() === ""
          ? null
          : String(record.external_txn_id),
    },
    classification: {
      txId,
      prelimCategory: category,
      scheduleCLineStaging: scheduleLineForCategory(category),
      businessUsePct: stagedBusinessUsePct,
      deductibleStagingAmount: deductibleAmount,
      personalAmount: direction === "inflow" ? 0 : amount - deductibleAmount,
      ruleId: createId("rule", [category]),
      groundingId: grounding.groundingId,
      confidence: requiresReview ? 0.75 : 0.95,
      reviewStatus: requiresReview ? "Needs review" : "Ready",
      reviewReason,
    },
    review: requiresReview
      ? {
          reviewId: createId("review", [txId]),
          objectType: "transaction",
          objectId: txId,
          severity: risk.owner === "cpa" || businessUseMissing ? "cpa-review" : "warning",
          owner: businessUseMissing ? "cpa" : risk.requiresReview ? risk.owner : "user",
          question: businessUseMissing
            ? `Determine the business-use percentage for ${payee}.`
            : direction === "inflow"
            ? `Classify ${payee} as income, refund, or transfer before expense treatment.`
            : receiptMissing
            ? `Attach receipt and confirm business purpose for ${payee}.`
            : `Review ${payee}.`,
          reason: reviewReason,
          groundingId: risk.requiresReview || businessUseMissing
            ? grounding.groundingId
            : "irs_recordkeeping_page",
          status: "open",
          resolution: "",
        }
      : null,
  };
}

function sameFields(left, right, fields) {
  return fields.every(([stored, incoming]) => left[stored] === right[incoming]);
}

function assertNoSourceCollision(db, source) {
  const existing = db.prepare("SELECT * FROM source_documents WHERE source_id = ?").get(source.sourceId);
  if (!existing) return false;
  const same = sameFields(existing, source, [
    ["file_name", "fileName"], ["doc_type", "docType"], ["institution", "institution"],
    ["platform", "platform"], ["tax_year", "taxYear"], ["period_start", "periodStart"],
    ["period_end", "periodEnd"], ["hash", "hash"], ["row_count", "rowCount"],
  ]);
  if (!same) throw new Error(`Duplicate source ID ${source.sourceId} represents different source facts`);
  return true;
}

function assertNoTransactionCollision(db, tx) {
  const existing = db.prepare("SELECT * FROM ledger_transactions WHERE tx_id = ?").get(tx.txId);
  if (!existing) return false;
  const same = sameFields(existing, tx, [
    ["source_id", "sourceId"], ["source_location", "sourceLocation"],
    ["transaction_date", "transactionDate"], ["post_date", "postDate"],
    ["amount", "amount"], ["direction", "direction"], ["payee", "payee"],
    ["memo", "memo"], ["account", "account"], ["normalized_payee", "normalizedPayee"],
  ]);
  if (!same) throw new Error(`Duplicate transaction ID ${tx.txId} represents different source facts`);
  return true;
}

function assertUniqueIncomingTransactions(transactions) {
  const byId = new Map();
  for (const transaction of transactions) {
    const existing = byId.get(transaction.tx.txId);
    if (existing && !sameFields(existing.tx, transaction.tx, [
      ["sourceId", "sourceId"], ["sourceLocation", "sourceLocation"],
      ["transactionDate", "transactionDate"], ["postDate", "postDate"],
      ["amount", "amount"], ["payee", "payee"], ["memo", "memo"], ["account", "account"],
    ])) {
      throw new Error(`Duplicate transaction ID ${transaction.tx.txId} represents different source facts`);
    }
    byId.set(transaction.tx.txId, transaction);
  }
}

function insertAuditEventOnce(db, event) {
  const existing = db.prepare("SELECT * FROM audit_events WHERE event_id = ?").get(event.eventId);
  if (!existing) {
    insertAuditEvent(db, event);
    return;
  }
  const same = sameFields(existing, event, [
    ["actor", "actor"], ["action", "action"], ["input_refs", "inputRefs"],
    ["output_refs", "outputRefs"], ["confidence", "confidence"],
    ["previous_value", "previousValue"], ["new_value", "newValue"],
    ["reason", "reason"], ["source_hashes", "sourceHashes"],
  ]);
  if (!same) throw new Error(`Conflicting audit event for existing ID ${event.eventId}`);
}

async function preflight(project, taxYear, inventory) {
  const sources = [];
  const transactions = [];
  const eligible = inventory.sources.filter((source) => source.numericEligible);
  if (eligible.length === 0) throw new Error("At least one eligible structured source is required");
  const sourceIds = new Set();
  for (const record of eligible) {
    const source = await readVerifiedSource(project, record);
    const sourceId = createId("src", [
      taxYear,
      source.kind,
      source.stableName,
      compactDigest(source.path),
    ]);
    if (sourceIds.has(sourceId)) throw new Error(`Duplicate source ID in inventory: ${sourceId}`);
    sourceIds.add(sourceId);
    const rows = await parseSourceRows(source);
    const sourceDocument = {
      sourceId,
      fileName: basename(source.path),
      docType: `${source.kind}_${source.extension.slice(1)}`,
      institution: source.kind,
      platform: source.path,
      accountLast4: "",
      taxYear,
      periodStart: `${taxYear}-01-01`,
      periodEnd: `${taxYear}-12-31`,
      hash: source.hash,
      extractionStatus: "loaded",
      pageCount: 0,
      rowCount: rows.length,
      version: 1,
    };
    sources.push({ source, sourceDocument });
    for (const row of rows) transactions.push(buildTransaction(source, row, taxYear, sourceId));
  }
  assertUniqueIncomingTransactions(transactions);
  return { sources, transactions };
}

export async function importStructuredSources(db, { project, taxYear: explicitTaxYear } = {}) {
  if (!project) throw new Error("importStructuredSources requires project");
  const taxYear = await resolveTaxYear(project, explicitTaxYear);
  const inventoryPath = resolve(project, "work", "source_inventory.json");
  const inventory = parseJson(await readFile(inventoryPath, "utf8"), "source_inventory.json");
  validateInventory(inventory);
  const prepared = await preflight(project, taxYear, inventory);

  const savepoint = `structured_import_${randomUUID().replaceAll("-", "")}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    insertGroundingRules(db, GROUNDING_RULES);
    for (const { sourceDocument } of prepared.sources) {
      const exists = assertNoSourceCollision(db, sourceDocument);
      if (!exists) insertSourceDocument(db, sourceDocument);
    }
    let reviewCount = 0;
    for (const item of prepared.transactions) {
      const exists = assertNoTransactionCollision(db, item.tx);
      if (!exists) insertLedgerTransaction(db, item.tx);
      const existingClassification = db
        .prepare("SELECT tx_id FROM expense_classifications WHERE tx_id = ?")
        .get(item.tx.txId);
      if (!existingClassification) insertExpenseClassification(db, item.classification);
      if (item.review) {
        const existingReview = db
          .prepare("SELECT status FROM review_items WHERE review_id = ?")
          .get(item.review.reviewId);
        if (!existingReview || existingReview.status === "open") {
          insertReviewItem(db, item.review);
        }
        reviewCount += 1;
      }
      insertAuditEventOnce(db, {
        eventId: createId("audit", ["structured_import", item.tx.txId]),
        actor: "system",
        action: "import-structured-transaction",
        inputRefs: `${item.tx.sourceId}:${item.tx.sourceLocation}`,
        outputRefs: item.tx.txId,
        confidence: 1,
        previousValue: "",
        newValue: item.classification.prelimCategory,
        reason: "Imported deterministic source facts from a verified structured source.",
        sourceHashes: item.source.hash,
      });
    }
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return {
      taxYear,
      sourceCount: prepared.sources.length,
      transactionCount: prepared.transactions.length,
      reviewCount,
    };
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Preserve the original import failure if SQLite already unwound the savepoint.
    }
    throw error;
  }
}
