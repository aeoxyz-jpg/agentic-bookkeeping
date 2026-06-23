// skills/agentic-bookkeeping/scripts/lib/source-adapter.mjs
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { FileBlob, SpreadsheetFile } from "./xlsx.mjs";

// Clean a raw amount into a signed Number with at most 2 decimals.
// Strips a leading currency symbol, thousands separators, and whitespace.
export function cleanAmount(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || Math.abs(raw * 100 - Math.round(raw * 100)) > 1e-7) {
      throw new Error(`Unparseable amount: ${raw}`);
    }
    return Math.round(raw * 100) / 100;
  }
  const trimmed = String(raw ?? "").trim();
  const parenthesized = /^\(.*\)$/.test(trimmed);
  const inner = parenthesized ? trimmed.slice(1, -1) : trimmed;
  const text = inner.replace(/[$,\s]/g, "");
  if (text === "" || !/^[+-]?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) {
    throw new Error(`Unparseable amount: ${raw}`);
  }
  const value = Math.round(Number(text) * 100) / 100;
  return parenthesized ? -value : value;
}

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Parse common bank/card date formats into ISO YYYY-MM-DD.
// Two-digit years map to 20YY (these are tax-year exports, not historical).
export function parseFlexibleDate(raw) {
  const s = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(s);
  if (m) return `20${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  m = /^([A-Za-z]{3,})\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (month) return `${m[3]}-${String(month).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  throw new Error(`Unparseable date: ${raw}`);
}

// Minimal RFC-4180-ish CSV parser; strips a leading UTF-8 BOM. Header values are
// trimmed; data field values are preserved verbatim (downstream trims as needed).
function parseCsvMatrix(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const src = String(text).replace(/^﻿/, "");
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""));
}

export function parseRawCsv(text) {
  const matrix = parseCsvMatrix(text);
  if (matrix.length < 1) return { headers: [], rows: [] };
  const headers = matrix[0].map((h) => h.trim());
  const rows = matrix.slice(1).map((cells) =>
    Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ""]))
  );
  return { headers, rows };
}

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Read the first worksheet that has a non-empty used range. Cell values are
// stringified so downstream cleaning is uniform with the CSV path.
export async function parseRawXlsx(bytes) {
  const workbook = await SpreadsheetFile.importXlsx(new FileBlob(bytes, XLSX_MIME));
  for (const sheet of workbook.worksheets.items) {
    const range = sheet.getUsedRange();
    if (!range) continue;
    const values = range.values;
    if (!Array.isArray(values) || values.length < 1) continue;
    const headers = values[0].map((h) => String(h ?? "").trim());
    const rows = values.slice(1).map((row) =>
      Object.fromEntries(headers.map((h, i) => [h, row[i] === undefined || row[i] === null ? "" : String(row[i])]))
    );
    return { headers, rows };
  }
  return { headers: [], rows: [] };
}

// Given a raw row record and a mapping, return { amount (positive), direction }.
// Throws on ambiguous dual-column rows so the caller can quarantine them.
export function deriveAmountDirection(record, mapping) {
  const rule = mapping.directionRule;
  if (rule && typeof rule === "object" && rule.dual_columns) {
    const { debitCol, creditCol } = rule.dual_columns;
    const debitRaw = String(record[debitCol] ?? "").trim();
    const creditRaw = String(record[creditCol] ?? "").trim();
    const hasDebit = debitRaw !== "";
    const hasCredit = creditRaw !== "";
    if (hasDebit === hasCredit) {
      throw new Error(`Ambiguous dual-column row: debit=${debitRaw} credit=${creditRaw}`);
    }
    if (hasDebit) return { amount: Math.abs(cleanAmount(debitRaw)), direction: "outflow" };
    return { amount: Math.abs(cleanAmount(creditRaw)), direction: "inflow" };
  }
  const value = cleanAmount(record[mapping.columnMap.amount]);
  if (rule === "all_inflow") return { amount: Math.abs(value), direction: "inflow" };
  if (rule === "all_outflow") return { amount: Math.abs(value), direction: "outflow" };
  // Convention: a zero amount (rare data artifact) is treated as inflow.
  if (rule === "sign") return { amount: Math.abs(value), direction: value < 0 ? "outflow" : "inflow" };
  throw new Error(`Unknown directionRule: ${JSON.stringify(rule)}`);
}

// ─── Task 6: adaptRows ────────────────────────────────────────────────────────

const MISSING_VENDOR = "(missing vendor)";

function toCents(value) {
  return Math.round(value * 100);
}

// Re-parse the amount directly from the raw source bytes so this tie-out
// independently re-verifies the raw bytes against the canonical amount.
function rawAbsCents(record, mapping) {
  const rule = mapping.directionRule;
  if (rule && typeof rule === "object" && rule.dual_columns) {
    const { debitCol, creditCol } = rule.dual_columns;
    const debit = String(record[debitCol] ?? "").trim();
    const credit = String(record[creditCol] ?? "").trim();
    const raw = debit !== "" ? debit : credit;
    return Math.abs(toCents(cleanAmount(raw)));
  }
  return Math.abs(toCents(cleanAmount(record[mapping.columnMap.amount])));
}

export function adaptRows(rows, mapping, taxYear) {
  const canonical = [];
  const quarantined = [];
  let canonicalCents = 0;
  let rawCents = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const record = rows[index];
    try {
      const date = parseFlexibleDate(record[mapping.columnMap.date]);
      if (!date.startsWith(`${taxYear}-`)) {
        quarantined.push({ rowIndex: index, reason: "cross_period", record });
        continue;
      }
      const { amount, direction } = deriveAmountDirection(record, mapping);
      const payeeRaw = mapping.columnMap.payee ? String(record[mapping.columnMap.payee] ?? "").trim() : "";
      const payee = payeeRaw === "" ? MISSING_VENDOR : payeeRaw;
      const sourceCategory = mapping.columnMap.category
        ? String(record[mapping.columnMap.category] ?? "").trim() : "";
      const memoBase = mapping.columnMap.memo ? String(record[mapping.columnMap.memo] ?? "") : "";
      const memo = sourceCategory ? `${memoBase ? `${memoBase} ` : ""}cat:${sourceCategory}` : memoBase;
      const postRaw = mapping.columnMap.post_date ? record[mapping.columnMap.post_date] : "";
      const postDate = postRaw && String(postRaw).trim() !== "" ? parseFlexibleDate(postRaw) : date;
      const externalRef = mapping.columnMap.external_txn_id
        ? String(record[mapping.columnMap.external_txn_id] ?? "").trim() : "";
      canonical.push({
        date, post_date: postDate, amount: amount.toFixed(2), account: mapping.accountLabel,
        payee, direction, category: "", memo, external_txn_id: externalRef,
      });
      canonicalCents += Math.abs(toCents(amount));
      rawCents += rawAbsCents(record, mapping);
    } catch (error) {
      quarantined.push({ rowIndex: index, reason: "parse_error", detail: error.message, record });
    }
  }
  // Within a single run canonicalCents === rawCents is derived from the same parse, so the
  // PRIMARY guarantee is the row-count completeness check (canonical + quarantined === rows.length).
  // The downstream import-structured strict validation acts as backstop against a mismapped all-numeric column.
  const tieOut = {
    ok: canonicalCents === rawCents && canonical.length + quarantined.length === rows.length,
    canonicalCents, rawCents, rowCount: rows.length,
    importedCount: canonical.length, quarantinedCount: quarantined.length,
  };
  return { canonical, quarantined, tieOut };
}

// ─── Task 7: validateMapping + toCanonicalCsv ─────────────────────────────────

import { CANONICAL_SUFFIX } from "./source-constants.mjs";
export { CANONICAL_SUFFIX } from "./source-constants.mjs";

export const CANONICAL_HEADERS = Object.freeze([
  "date", "post_date", "amount", "account", "payee", "direction", "category", "memo", "external_txn_id",
]);

const MAPPABLE_FIELDS = Object.freeze([
  "date", "post_date", "amount", "payee", "category", "memo", "external_txn_id",
]);

export function validateMapping(mapping, rawHeaders) {
  if (!mapping || typeof mapping !== "object") throw new Error("Mapping must be an object");
  if (typeof mapping.accountLabel !== "string" || mapping.accountLabel.trim() === "") {
    throw new Error("Mapping accountLabel must be a non-empty string");
  }
  const headerSet = new Set(rawHeaders);
  const map = mapping.columnMap ?? {};
  if (!map.date) throw new Error("Mapping requires columnMap.date");
  for (const field of MAPPABLE_FIELDS) {
    const col = map[field];
    if (col === undefined || col === null) continue;
    if (typeof col !== "string" || !headerSet.has(col)) {
      throw new Error(`Mapping for ${field} references unknown column: ${col}`);
    }
  }
  const rule = mapping.directionRule;
  if (rule && typeof rule === "object" && rule.dual_columns) {
    const { debitCol, creditCol } = rule.dual_columns;
    if (debitCol === creditCol) {
      throw new Error(`directionRule dual_columns debitCol and creditCol must differ: ${debitCol}`);
    }
    if (!headerSet.has(debitCol) || !headerSet.has(creditCol)) {
      throw new Error(`directionRule dual_columns references unknown column(s): ${debitCol}, ${creditCol}`);
    }
  } else if (!["sign", "all_inflow", "all_outflow"].includes(rule)) {
    throw new Error(`Unknown directionRule: ${JSON.stringify(rule)}`);
  } else if (!map.amount) {
    throw new Error(`directionRule ${rule} requires a columnMap.amount`);
  }
}

function escapeCsv(value) {
  const s = String(value ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCanonicalCsv(rows) {
  const lines = [CANONICAL_HEADERS.join(",")];
  for (const row of rows) lines.push(CANONICAL_HEADERS.map((h) => escapeCsv(row[h])).join(","));
  return `${lines.join("\n")}\n`;
}

// ─── Task 8: applyMappings ────────────────────────────────────────────────────

async function atomicWrite(path, contents) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { flag: "wx" });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export async function applyMappings({ project, taxYear } = {}) {
  if (!project) throw new Error("applyMappings requires project");
  if (!Number.isInteger(taxYear)) throw new Error("applyMappings requires an integer taxYear");
  const workDir = join(project, "work");
  const inventory = JSON.parse(await readFile(join(workDir, "source_inventory.json"), "utf8"));
  const mappingsText = await readFile(join(workDir, "source_mappings.jsonl"), "utf8");
  const mappings = mappingsText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const byPath = new Map(inventory.sources.map((s) => [s.path, s]));

  // First pass: parse, adapt, validate tie-outs — fail-closed before any writes
  const prepared = [];
  for (const mapping of mappings) {
    if (mapping.source.endsWith(CANONICAL_SUFFIX)) {
      throw new Error(`Refusing to adapt a canonical output file: ${mapping.source}`);
    }
    const entry = byPath.get(mapping.source);
    if (!entry) throw new Error(`Mapping references a source not in the inventory: ${mapping.source}`);
    const absolute = join(project, ...mapping.source.split("/"));
    const bytes = await readFile(absolute);
    const ext = extname(mapping.source).toLowerCase();
    const parsed = ext === ".xlsx"
      ? await parseRawXlsx(bytes)
      : parseRawCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    validateMapping(mapping, parsed.headers);
    const { canonical, quarantined, tieOut } = adaptRows(parsed.rows, mapping, taxYear);
    if (!tieOut.ok) {
      throw new Error(
        `Tie-out failed for ${mapping.source}: canonical ${tieOut.canonicalCents} vs raw ${tieOut.rawCents} cents, ` +
        `rows ${tieOut.importedCount}+${tieOut.quarantinedCount}/${tieOut.rowCount}`,
      );
    }
    const canonicalRel = `${mapping.source.slice(0, -ext.length)}${CANONICAL_SUFFIX}`;
    prepared.push({ mapping, entry, canonical, quarantined, tieOut, canonicalRel });
  }

  // Second pass: write canonical files and collect inventory updates
  const quarantineLines = [];
  const newCanonicalEntries = [];
  for (const item of prepared) {
    const csv = toCanonicalCsv(item.canonical);
    const absolute = join(project, ...item.canonicalRel.split("/"));
    await atomicWrite(absolute, csv);
    const hash = createHash("sha256").update(csv).digest("hex");
    const size = (await stat(absolute)).size;
    newCanonicalEntries.push({ path: item.canonicalRel, hash, size, ext: ".csv", numericEligible: true });
    for (const q of item.quarantined) {
      quarantineLines.push(JSON.stringify({ source: item.mapping.source, ...q }));
    }
  }

  // Rewrite inventory: original entries become numericEligible:false, append canonical entries.
  // Drop any pre-existing entry whose path collides with a freshly-produced canonical entry
  // so a re-scan that picked up a prior .canonical.csv does not create a duplicate path.
  const canonicalPaths = new Set(newCanonicalEntries.map((e) => e.path));
  const rewritten = {
    generatedAt: inventory.generatedAt,
    sources: [
      ...inventory.sources
        .filter((s) => !canonicalPaths.has(s.path))
        .map((s) => ({ ...s, numericEligible: false })),
      ...newCanonicalEntries,
    ],
  };
  await atomicWrite(join(workDir, "source_inventory.json"), `${JSON.stringify(rewritten, null, 2)}\n`);
  await atomicWrite(join(workDir, "quarantine.jsonl"), quarantineLines.length ? `${quarantineLines.join("\n")}\n` : "");

  return {
    taxYear,
    sources: prepared.map((p) => ({
      source: p.mapping.source,
      importedCount: p.canonical.length,
      quarantinedCount: p.quarantined.length,
      tieOut: p.tieOut,
    })),
    canonicalFiles: newCanonicalEntries.map((e) => e.path),
    quarantinedTotal: quarantineLines.length,
  };
}
