import test from "node:test";
import assert from "node:assert/strict";
import { SpreadsheetFile, Workbook, FileBlob } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

async function buildBytes(rows, sheetName = "Sheet1") {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add(sheetName);
  const colCount = rows[0].length;
  const lastCol = String.fromCharCode(64 + colCount);
  sheet.getRange(`A1:${lastCol}${rows.length}`).values = rows;
  const blob = await SpreadsheetFile.exportXlsx(wb);
  return Buffer.from(blob.data);
}

test("write→read round-trip preserves strings and numbers", async () => {
  const bytes = await buildBytes([
    ["date", "amount", "payee"],
    ["2025-01-10", 4137.69, "Client A"],
  ]);
  const wb = await SpreadsheetFile.importXlsx(new FileBlob(bytes, XLSX_MIME));
  const sheet = wb.worksheets.items[0];
  assert.equal(sheet.name, "Sheet1");
  const range = sheet.getUsedRange();
  assert.equal(range.rowCount, 2);
  assert.equal(range.columnCount, 3);
  assert.deepEqual(range.values[0], ["date", "amount", "payee"]);
  assert.equal(range.values[1][0], "2025-01-10");
  assert.equal(range.values[1][1], 4137.69);
  assert.equal(range.values[1][2], "Client A");
});

test("numeric Excel serial date is returned as a number, not coerced to Date", async () => {
  const bytes = await buildBytes([
    ["date", "amount"],
    [45667, 0.3],
  ]);
  const wb = await SpreadsheetFile.importXlsx(new FileBlob(bytes, XLSX_MIME));
  const range = wb.worksheets.items[0].getUsedRange();
  assert.equal(typeof range.values[1][0], "number");
  assert.equal(range.values[1][0], 45667);
});

test("empty sheet returns null used range", async () => {
  const wb = Workbook.create();
  wb.worksheets.add("Empty");
  const blob = await SpreadsheetFile.exportXlsx(wb);
  const reloaded = await SpreadsheetFile.importXlsx(new FileBlob(Buffer.from(blob.data), XLSX_MIME));
  assert.equal(reloaded.worksheets.items[0].getUsedRange(), null);
});

test("single-cell assignment and number format do not throw and round-trip the value", async () => {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add("S");
  sheet.getRange("A1").values = [["Title"]];
  sheet.getRange("B2").values = [[12.5]];
  sheet.getRange("B2:B2").format.numberFormat = "$#,##0.00";
  const blob = await SpreadsheetFile.exportXlsx(wb);
  const wb2 = await SpreadsheetFile.importXlsx(new FileBlob(Buffer.from(blob.data), XLSX_MIME));
  const v = wb2.worksheets.items[0].getUsedRange().values;
  assert.equal(v[0][0], "Title");
  assert.equal(v[1][1], 12.5);
});

test("full-column width and block format assignment do not throw", async () => {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add("S");
  sheet.getRange("A1:C1").values = [["a", "b", "c"]];
  sheet.getRange("A1:C1").format = {
    fill: "#16324F",
    font: { name: "Aptos", size: 10, color: "#FFFFFF", bold: true },
    horizontalAlignment: "center",
    verticalAlignment: "center",
    wrapText: true,
    borders: { preset: "all", style: "thin", color: "#D9E2EC" },
  };
  sheet.getRange("A:A").format.columnWidthPx = 120;
  const blob = await SpreadsheetFile.exportXlsx(wb);
  assert.ok(Buffer.from(blob.data).length > 0);
});

test("multiple sheets are all readable via worksheets.items", async () => {
  const wb = Workbook.create();
  wb.worksheets.add("One").getRange("A1").values = [["x"]];
  wb.worksheets.add("Two").getRange("A1").values = [["y"]];
  const blob = await SpreadsheetFile.exportXlsx(wb);
  const wb2 = await SpreadsheetFile.importXlsx(new FileBlob(Buffer.from(blob.data), XLSX_MIME));
  assert.deepEqual(wb2.worksheets.items.map((s) => s.name), ["One", "Two"]);
});

test("inspect regex match scans cell text and reports matches in ndjson", async () => {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add("Errors");
  sheet.getRange("A1:B2").values = [
    ["clean", 42],
    ["#REF!", "#DIV/0!"],
  ];
  const scan = await wb.inspect({
    kind: "match",
    searchTerm: "#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A",
    options: { useRegex: true, maxResults: 100 },
    summary: "formula error scan",
  });
  const matches = scan.ndjson.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(matches[0].matches.length, 2);
});

test("inspect detects real exceljs formula-error cells (error object, not literal text)", async () => {
  const wb = Workbook.create();
  const sheet = wb.worksheets.add("Errors");
  // Inject genuine exceljs error cells: the token lives in .error / .result.error,
  // never in a rendered literal string. The fail-closed gate must still catch these.
  sheet._ws.getCell("A1").value = { formula: "B1/0", result: { error: "#DIV/0!" } };
  sheet._ws.getCell("A2").value = { error: "#REF!" };
  const scan = await wb.inspect({
    kind: "match",
    searchTerm: "#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A",
    options: { useRegex: true, maxResults: 100 },
    summary: "formula error scan",
  });
  const matches = scan.ndjson.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(matches[0].matches.length, 2);
});

test("inspect regex match returns zero matches on a clean workbook", async () => {
  const wb = Workbook.create();
  wb.worksheets.add("Clean").getRange("A1:B1").values = [["ok", 100]];
  const scan = await wb.inspect({
    kind: "match",
    searchTerm: "#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A",
    options: { useRegex: true, maxResults: 100 },
  });
  const matches = scan.ndjson.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(matches[0]?.matches?.length ?? 0, 0);
});
