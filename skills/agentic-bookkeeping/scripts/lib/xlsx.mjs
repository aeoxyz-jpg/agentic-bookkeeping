// Compat shim: re-implements the @oai/artifact-tool xlsx surface on exceljs.
// Contract is value-equivalence on cell .values, not byte-identical output.
// Styling is best-effort (no test asserts it); cell values must round-trip exactly.
import ExcelJS from "exceljs";

// ---- A1 reference parsing ----------------------------------------------------

function columnLettersToNumber(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n; // 1-based
}

// Returns { c1, r1, c2, r2, fullColumn } with 1-based indices.
// Forms: "A1", "A1:D4", "A:A" (full column), "A4:E4".
function parseA1(a1) {
  const [startRef, endRef] = a1.split(":");
  const start = startRef.match(/^([A-Z]+)(\d+)?$/);
  if (!start) throw new Error(`Unsupported A1 reference: ${a1}`);
  const c1 = columnLettersToNumber(start[1]);
  const r1 = start[2] ? Number(start[2]) : undefined;
  if (endRef === undefined) {
    return { c1, r1, c2: c1, r2: r1, fullColumn: r1 === undefined };
  }
  const end = endRef.match(/^([A-Z]+)(\d+)?$/);
  if (!end) throw new Error(`Unsupported A1 reference: ${a1}`);
  const c2 = columnLettersToNumber(end[1]);
  const r2 = end[2] ? Number(end[2]) : undefined;
  return { c1, r1, c2, r2, fullColumn: r1 === undefined && r2 === undefined };
}

// ---- value normalization (read side) ----------------------------------------

// exceljs cell.value may be: primitive, Date, {formula, result}, {richText},
// {text, hyperlink}, or null. Reduce to the primitive the old tool returned.
function normalizeCellValue(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value;
  if (typeof value === "object") {
    if ("result" in value) return normalizeCellValue(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((r) => r.text).join("");
    if ("text" in value) return value.text;
    return String(value);
  }
  return value;
}

// ---- style mapping (write side, best-effort) --------------------------------

function hexToArgb(hex) {
  if (typeof hex !== "string") return undefined;
  const clean = hex.replace("#", "");
  return clean.length === 6 ? `FF${clean.toUpperCase()}` : clean.toUpperCase();
}

function applyStyle(cell, style) {
  if (!style || typeof style !== "object") return;
  if (style.fill) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: hexToArgb(style.fill) } };
  }
  if (style.font) {
    const f = style.font;
    cell.font = {
      name: f.name,
      size: f.size,
      bold: f.bold,
      italic: f.italic,
      color: f.color ? { argb: hexToArgb(f.color) } : undefined,
    };
  }
  const alignment = {};
  if (style.horizontalAlignment) alignment.horizontal = style.horizontalAlignment;
  if (style.verticalAlignment) alignment.vertical = style.verticalAlignment;
  if (style.wrapText) alignment.wrapText = true;
  if (Object.keys(alignment).length) cell.alignment = alignment;
  if (style.borders) {
    const edge = { style: style.borders.style || "thin", color: { argb: hexToArgb(style.borders.color) } };
    cell.border = { top: edge, left: edge, bottom: edge, right: edge };
  }
  if (style.numberFormat) cell.numFmt = style.numberFormat;
}

// ---- Range -------------------------------------------------------------------

class Range {
  constructor(ws, ref) {
    this._ws = ws;
    this._ref = parseA1(ref);
  }

  _eachCell(fn) {
    const { c1, r1, c2, r2 } = this._ref;
    for (let r = r1; r <= r2; r += 1) {
      for (let c = c1; c <= c2; c += 1) {
        fn(this._ws.getRow(r).getCell(c), r - r1, c - c1);
      }
    }
  }

  set values(grid) {
    this._eachCell((cell, i, j) => {
      const row = grid[i];
      cell.value = row === undefined ? null : row[j] ?? null;
    });
  }

  get values() {
    const { c1, r1, c2, r2 } = this._ref;
    const out = [];
    for (let r = r1; r <= r2; r += 1) {
      const rowArr = [];
      for (let c = c1; c <= c2; c += 1) {
        rowArr.push(normalizeCellValue(this._ws.getRow(r).getCell(c).value));
      }
      out.push(rowArr);
    }
    return out;
  }

  set format(style) {
    if (this._ref.fullColumn) return; // whole-object style never targets full columns
    this._eachCell((cell) => applyStyle(cell, style));
  }

  // Mutable handle: `range.format.numberFormat = x` / `range.format.columnWidthPx = x`.
  get format() {
    const range = this;
    return {
      set numberFormat(fmt) {
        range._eachCell((cell) => {
          cell.numFmt = fmt;
        });
      },
      set columnWidthPx(px) {
        const { c1, c2 } = range._ref;
        for (let c = c1; c <= c2; c += 1) {
          range._ws.getColumn(c).width = px / 7; // px→char-width approximation (cosmetic)
        }
      },
    };
  }
}

// ---- Sheet -------------------------------------------------------------------

class Sheet {
  constructor(ws) {
    this._ws = ws;
  }

  get name() {
    return this._ws.name;
  }

  getRange(a1) {
    return new Range(this._ws, a1);
  }

  getUsedRange() {
    let maxRow = 0;
    let maxCol = 0;
    this._ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      maxRow = Math.max(maxRow, rowNumber);
      row.eachCell({ includeEmpty: false }, (_cell, colNumber) => {
        maxCol = Math.max(maxCol, colNumber);
      });
    });
    if (maxRow === 0 || maxCol === 0) return null;
    const range = new Range(this._ws, `A1:${columnNumberToLetters(maxCol)}${maxRow}`);
    range.rowCount = maxRow;
    range.columnCount = maxCol;
    return range;
  }
}

function columnNumberToLetters(index) {
  let label = "";
  let value = index;
  while (value > 0) {
    const rem = (value - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    value = Math.floor((value - 1) / 26);
  }
  return label;
}

// ---- Workbook ----------------------------------------------------------------

class WorksheetCollection {
  constructor(wb) {
    this._wb = wb;
  }

  add(name) {
    return new Sheet(this._wb.addWorksheet(name));
  }

  get items() {
    return this._wb.worksheets.map((ws) => new Sheet(ws));
  }
}

export class Workbook {
  constructor(excelWorkbook) {
    this._wb = excelWorkbook;
    this.worksheets = new WorksheetCollection(excelWorkbook);
  }

  static create() {
    return new Workbook(new ExcelJS.Workbook());
  }

  // Search every cell's text for a term, returning NDJSON whose first line
  // carries a `matches` array. The export path uses this to fail closed on
  // spreadsheet formula errors (#REF!, #DIV/0!, ...). Mirrors the old tool's
  // { kind: "match", searchTerm, options: { useRegex, maxResults } } surface.
  async inspect({ searchTerm, options = {} } = {}) {
    const { useRegex = false, maxResults = Infinity } = options;
    const matcher = useRegex
      ? new RegExp(searchTerm)
      : { test: (text) => text.includes(searchTerm) };
    const matches = [];
    for (const ws of this._wb.worksheets) {
      ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          if (matches.length >= maxResults) return;
          // exceljs represents formula errors as objects; the error token lives in
          // cell.value.error or cell.value.result.error, which normalizeCellValue's
          // read path never surfaces. Read it here (local to inspect) so the
          // fail-closed gate detects genuine error cells, not just literal text.
          const raw = cell.value;
          let text;
          if (raw && typeof raw === "object" && !(raw instanceof Date)) {
            const err = raw.error ?? (raw.result && typeof raw.result === "object" ? raw.result.error : undefined);
            if (err != null) {
              text = String(err);
            } else {
              const normalized = normalizeCellValue(raw);
              if (normalized === null) return;
              text = normalized instanceof Date ? normalized.toISOString() : String(normalized);
            }
          } else {
            const normalized = normalizeCellValue(raw);
            if (normalized === null) return;
            text = normalized instanceof Date ? normalized.toISOString() : String(normalized);
          }
          if (matcher.test(text)) {
            matches.push({
              sheet: ws.name,
              cell: `${columnNumberToLetters(colNumber)}${rowNumber}`,
              value: text,
            });
          }
        });
      });
    }
    return { ndjson: `${JSON.stringify({ matches })}\n` };
  }
}

// ---- FileBlob ----------------------------------------------------------------

export class FileBlob {
  constructor(bytes, mimeType) {
    this.bytes = bytes;
    this.mimeType = mimeType;
  }
}

// ---- SpreadsheetFile ---------------------------------------------------------

export const SpreadsheetFile = {
  async importXlsx(fileBlob) {
    const wb = new ExcelJS.Workbook();
    const bytes = fileBlob && fileBlob.bytes !== undefined ? fileBlob.bytes : fileBlob;
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    await wb.xlsx.load(buffer);
    return new Workbook(wb);
  },

  async exportXlsx(workbook) {
    const buffer = await workbook._wb.xlsx.writeBuffer();
    return { data: Buffer.from(buffer) };
  },
};
