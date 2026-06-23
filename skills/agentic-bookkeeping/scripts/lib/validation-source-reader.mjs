import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";
import { FileBlob, SpreadsheetFile } from "./xlsx.mjs";

const ALLOWED_KINDS = new Set(["bank", "cards", "income", "tax_forms"]);
const ALLOWED_EXTENSIONS = new Set([".csv", ".xlsx"]);
const REQUIRED_HEADERS = ["date", "amount", "account", "direction"];
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_CSV_COLUMNS = 100;
const MAX_CSV_FIELD_LENGTH = 100_000;
const MAX_CSV_ROWS = 100_000;
const MAX_XLSX_ZIP_ENTRIES = 1_000;
const MAX_XLSX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const MAX_WORKBOOK_SHEETS = 20;
const MAX_WORKSHEET_ROWS = 100_001;
const MAX_WORKSHEET_COLUMNS = 100;
const MAX_WORKBOOK_CELLS = 1_000_000;
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DAY_MS = 86_400_000;

export class ValidationSourceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fail(code, message) {
  throw new ValidationSourceError(code, message);
}

function sourceDetails(path) {
  const normalized = String(path).replaceAll("\\", "/").normalize("NFC");
  const parts = normalized.split("/");
  const extension = extname(normalized).toLowerCase();
  const kind = parts[1];
  if (
    parts.length < 3 ||
    parts[0] !== "sources" ||
    !ALLOWED_KINDS.has(kind) ||
    !ALLOWED_EXTENSIONS.has(extension) ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    fail("inventory_malformed", `Inventory path is not an eligible structured source: ${path}`);
  }
  return { normalized, extension, kind };
}

async function verifiedBytes(project, record) {
  const details = sourceDetails(record.path);
  const canonicalProject = await realpath(project);
  const canonicalSources = await realpath(resolve(canonicalProject, "sources"));
  let current = canonicalProject;
  for (const part of details.normalized.split("/").slice(0, -1)) {
    current = resolve(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      fail("source_path_unsafe", `Source ancestor must be a regular directory: ${details.normalized}`);
    }
  }
  const canonicalParent = await realpath(current);
  if (canonicalParent !== canonicalSources && !canonicalParent.startsWith(`${canonicalSources}${sep}`)) {
    fail("source_path_unsafe", `Source resolves outside the sources directory: ${details.normalized}`);
  }
  const sourcePath = resolve(canonicalProject, ...details.normalized.split("/"));
  const before = await lstat(sourcePath).catch((error) => {
    if (error.code === "ENOENT") fail("source_integrity_mismatch", `Inventory source is missing: ${details.normalized}`);
    throw error;
  });
  if (before.isSymbolicLink() || !before.isFile()) {
    fail("source_path_unsafe", `Structured source must be a regular non-symbolic-link file: ${details.normalized}`);
  }
  if (before.size > MAX_SOURCE_BYTES) {
    fail("source_resource_limit", `Structured source byte limit is ${MAX_SOURCE_BYTES}: ${details.normalized}`);
  }
  let handle;
  try {
    handle = await open(sourcePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      fail("source_path_unsafe", `Source changed before validation read: ${details.normalized}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const pathAfter = await lstat(sourcePath);
    if (
      opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size ||
      opened.mtimeMs !== after.mtimeMs || pathAfter.isSymbolicLink() ||
      pathAfter.dev !== after.dev || pathAfter.ino !== after.ino
    ) {
      fail("source_path_unsafe", `Source changed during validation read: ${details.normalized}`);
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash.toLowerCase() !== record.hash.toLowerCase() || bytes.length !== record.size) {
      fail(
        "source_integrity_mismatch",
        `Current hash or size does not match inventory for ${details.normalized}`
      );
    }
    return { ...details, bytes, hash, size: bytes.length };
  } finally {
    await handle?.close();
  }
}

function canonicalHeader(value) {
  const header = String(value ?? "").trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return {
    transaction_date: "date",
    posting_date: "post_date",
    flow: "direction",
    flow_direction: "direction",
    transaction_direction: "direction",
    // These are the complete supported income-component aliases. Generic amount is intentionally excluded.
    gross: "gross_receipts",
    gross_amount: "gross_receipts",
    refund_amount: "refunds",
    processing_fees: "fees",
    net: "net_deposit",
  }[header] ?? header;
}

function parseCsv(text, path) {
  const rows = [];
  let fields = [];
  let field = "";
  let state = "start";
  let line = 1;
  let rowStart = 1;
  const append = (character) => {
    if (field.length >= MAX_CSV_FIELD_LENGTH) {
      fail("source_resource_limit", `CSV field limit is ${MAX_CSV_FIELD_LENGTH} in ${path} line ${line}`);
    }
    field += character;
  };
  const finishField = () => {
    if (fields.length >= MAX_CSV_COLUMNS) {
      fail("source_resource_limit", `CSV column limit is ${MAX_CSV_COLUMNS} in ${path}`);
    }
    fields.push(field);
    field = "";
  };
  const finishRow = () => {
    finishField();
    if (fields.some((value) => value !== "")) {
      if (rows.length >= MAX_CSV_ROWS + 1) {
        fail("source_resource_limit", `CSV data row limit is ${MAX_CSV_ROWS} in ${path}`);
      }
      rows.push({ values: fields, rowNumber: rowStart });
    }
    fields = [];
    rowStart = line + 1;
  };
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (state === "quoted") {
      if (character === '"' && text[index + 1] === '"') {
        append('"');
        index += 1;
      } else if (character === '"') state = "after-quote";
      else {
        append(character);
        if (character === "\n") line += 1;
      }
    } else if (state === "after-quote") {
      if (character === ",") {
        finishField();
        state = "start";
      } else if (character === "\n" || character === "\r") {
        finishRow();
        if (character === "\r" && text[index + 1] === "\n") index += 1;
        line += 1;
        state = "start";
      } else fail("source_parse_failed", `Malformed CSV after quote in ${path} line ${line}`);
    } else if (character === '"') {
      if (state === "unquoted") fail("source_parse_failed", `Malformed quote in ${path} line ${line}`);
      state = "quoted";
    } else if (character === ",") {
      finishField();
      state = "start";
    } else if (character === "\n" || character === "\r") {
      finishRow();
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      line += 1;
      state = "start";
    } else {
      append(character);
      state = "unquoted";
    }
  }
  if (state === "quoted") fail("source_parse_failed", `Unterminated quoted field in ${path}`);
  if (state !== "start" || field || fields.length) finishRow();
  return rows;
}

function inspectZip(bytes, path) {
  const endSignature = 0x06054b50;
  const centralSignature = 0x02014b50;
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
    if (bytes.readUInt32LE(offset) === endSignature && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) {
      end = offset;
      break;
    }
  }
  if (end < 0) fail("source_parse_failed", `Malformed XLSX ZIP directory: ${path}`);
  const entries = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12);
  const centralOffset = bytes.readUInt32LE(end + 16);
  if (entries > MAX_XLSX_ZIP_ENTRIES) {
    fail("source_resource_limit", `XLSX ZIP entry limit is ${MAX_XLSX_ZIP_ENTRIES}: ${path}`);
  }
  let offset = centralOffset;
  let total = 0;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > centralOffset + centralSize || bytes.readUInt32LE(offset) !== centralSignature) {
      fail("source_parse_failed", `Malformed XLSX ZIP entry: ${path}`);
    }
    const size = bytes.readUInt32LE(offset + 24);
    total += size;
    if (size === 0xffffffff || total > MAX_XLSX_UNCOMPRESSED_BYTES) {
      fail("source_resource_limit", `XLSX uncompressed byte limit is ${MAX_XLSX_UNCOMPRESSED_BYTES}: ${path}`);
    }
    offset += 46 + bytes.readUInt16LE(offset + 28) + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
}

function rowsFromGrid(values, path, sheetName) {
  if (!Array.isArray(values) || values.length < 2 || !Array.isArray(values[0])) return [];
  const headers = values[0].map(canonicalHeader);
  if (!REQUIRED_HEADERS.every((header) => headers.includes(header))) return [];
  if (new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length) {
    fail("source_parse_failed", `Duplicate structured header in ${path}`);
  }
  return values.slice(1).map((valuesRow, index) => ({
    rowNumber: index + 2,
    sheetName,
    record: Object.fromEntries(headers.map((header, column) => [header, valuesRow[column]])),
  }));
}

async function parsedRows(source) {
  if (source.extension === ".csv") {
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
    } catch {
      fail("source_parse_failed", `Malformed UTF-8 in ${source.normalized}`);
    }
    const values = parseCsv(text, source.normalized);
    if (values.length < 2) fail("source_parse_failed", `Unsupported CSV shape in ${source.normalized}`);
    const headers = values[0].values.map(canonicalHeader);
    if (!REQUIRED_HEADERS.every((header) => headers.includes(header))) {
      fail("source_parse_failed", `Missing required headers in ${source.normalized}: ${REQUIRED_HEADERS.join(", ")}`);
    }
    if (new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length) {
      fail("source_parse_failed", `Duplicate structured header in ${source.normalized}`);
    }
    return values.slice(1).map((row) => {
      if (row.values.length !== headers.length) fail("source_parse_failed", `CSV row width mismatch in ${source.normalized} row ${row.rowNumber}`);
      return { rowNumber: row.rowNumber, sheetName: "", record: Object.fromEntries(headers.map((header, index) => [header, row.values[index]])) };
    });
  }
  inspectZip(source.bytes, source.normalized);
  let workbook;
  try {
    workbook = await SpreadsheetFile.importXlsx(new FileBlob(source.bytes, XLSX_MIME));
  } catch (error) {
    fail("source_parse_failed", `Unable to parse workbook ${source.normalized}: ${error.message}`);
  }
  if (workbook.worksheets.items.length > MAX_WORKBOOK_SHEETS) {
    fail("source_resource_limit", `Workbook sheet limit is ${MAX_WORKBOOK_SHEETS}: ${source.normalized}`);
  }
  let cells = 0;
  const matches = [];
  for (const sheet of workbook.worksheets.items) {
    const range = sheet.getUsedRange();
    if (!range) continue;
    if (range.rowCount > MAX_WORKSHEET_ROWS || range.columnCount > MAX_WORKSHEET_COLUMNS) {
      fail("source_resource_limit", `Workbook row or column limit exceeded: ${source.normalized}`);
    }
    cells += range.rowCount * range.columnCount;
    if (cells > MAX_WORKBOOK_CELLS) fail("source_resource_limit", `Workbook cell limit is ${MAX_WORKBOOK_CELLS}: ${source.normalized}`);
    const rows = rowsFromGrid(range.values, source.normalized, sheet.name);
    if (rows.length) matches.push(...rows);
  }
  if (!matches.length) fail("source_parse_failed", `No workbook sheet has required transaction headers: ${source.normalized}`);
  return matches;
}

export function parseSourceCents(value, path = "source", rowNumber = 0) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      fail("unsupported_source_precision", `Unsupported amount precision in ${path} row ${rowNumber}: ${value}`);
    }
    value = String(value);
  }
  const text = String(value ?? "").trim();
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) fail("unsupported_source_precision", `Unsupported amount precision in ${path} row ${rowNumber}: ${value}`);
  const magnitude = BigInt(match[2]) * 100n + BigInt((match[3] ?? "").padEnd(2, "0") || "0");
  return match[1] === "-" ? -magnitude : magnitude;
}

function sourceDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value))) {
    return new Date(Date.UTC(1899, 11, 30) + Number(value) * DAY_MS).toISOString().slice(0, 10);
  }
  if (typeof value === "string" && value.includes("T")) return value.slice(0, 10);
  return String(value ?? "");
}

function normalizedRow(source, row, taxYear) {
  const date = sourceDate(row.record.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(`${taxYear}-`)) {
    fail("source_parse_failed", `Invalid or wrong-year date in ${source.normalized} row ${row.rowNumber}`);
  }
  const account = String(row.record.account ?? "").trim();
  const direction = String(row.record.direction ?? "").trim().toLowerCase();
  if (!account || !["inflow", "outflow"].includes(direction)) {
    fail("source_parse_failed", `Invalid account or direction in ${source.normalized} row ${row.rowNumber}`);
  }
  const amountCents = parseSourceCents(row.record.amount, source.normalized, row.rowNumber);
  const signedCents = direction === "inflow"
    ? (amountCents < 0n ? -amountCents : amountCents)
    : -(amountCents < 0n ? -amountCents : amountCents);
  const incomeFields = ["gross_receipts", "refunds", "fees", "net_deposit"];
  const hasIncomeComponents = source.kind === "income" && incomeFields.every((field) =>
    row.record[field] !== undefined && row.record[field] !== null && String(row.record[field]).trim() !== ""
  );
  return {
    source_path: source.normalized,
    row_number: row.rowNumber,
    date,
    month: date.slice(0, 7),
    account,
    direction,
    amount_cents: amountCents,
    signed_cents: signedCents,
    income_components: hasIncomeComponents ? {
      gross_receipts_cents: parseSourceCents(row.record.gross_receipts, source.normalized, row.rowNumber),
      refunds_cents: parseSourceCents(row.record.refunds, source.normalized, row.rowNumber),
      fees_cents: parseSourceCents(row.record.fees, source.normalized, row.rowNumber),
      net_deposit_cents: parseSourceCents(row.record.net_deposit, source.normalized, row.rowNumber),
    } : null,
  };
}

export async function readValidationSource(project, record, taxYear) {
  const source = await verifiedBytes(project, record);
  const rows = (await parsedRows(source)).map((row) => normalizedRow(source, row, taxYear));
  return {
    path: source.normalized,
    kind: source.kind,
    extension: source.extension,
    hash: source.hash,
    size: source.size,
    file_name: basename(source.normalized),
    rows,
  };
}
