import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SpreadsheetFile, Workbook } from "./xlsx.mjs";
import {
  listAuditEvents,
  listGroundingRules,
  listIncomeClassifications,
  listIncomeItems,
  listReviewItems,
  listSourceDocuments,
  listTransactions,
} from "./sqlite-store.mjs";
import { prepareValidationContext, validatePackage } from "./package-validation.mjs";
import { createZipArchive } from "./zip-archive.mjs";
import { PRODUCT_SCOPE } from "./product-scope.mjs";

const WORKBOOK_NAME = (taxYear) => `cpa_bookkeeping_package_${taxYear}.xlsx`;
const ZIP_NAME = (taxYear) => `cpa_bookkeeping_package_${taxYear}.zip`;
const MANIFEST_NAME = "package_manifest.json";

const currencyFmt = "$#,##0.00;[Red]($#,##0.00);-";
const percentFmt = '0"%"';
const headerFill = "#16324F";
const border = { preset: "all", style: "thin", color: "#D9E2EC" };

function columnLetter(index) {
  let label = "";
  let value = index;
  while (value >= 0) {
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26) - 1;
  }
  return label;
}

function addTitle(sheet, title, subtitle, lastColumn) {
  sheet.getRange("A1").values = [[title]];
  sheet.getRange(`A1:${lastColumn}1`).format = {
    fill: headerFill,
    font: { name: "Aptos Display", size: 16, color: "#FFFFFF", bold: true },
    verticalAlignment: "center",
  };
  sheet.getRange("A2").values = [[subtitle]];
  sheet.getRange(`A2:${lastColumn}2`).format = {
    fill: "#EEF4FA",
    font: { name: "Aptos", size: 10, color: "#334155", italic: true },
    wrapText: true,
  };
}

function styleTable(sheet, headerRange, bodyRange) {
  sheet.getRange(headerRange).format = {
    fill: headerFill,
    font: { name: "Aptos", size: 10, color: "#FFFFFF", bold: true },
    horizontalAlignment: "center",
    verticalAlignment: "center",
    wrapText: true,
    borders: border,
  };
  sheet.getRange(bodyRange).format = {
    fill: "#FFFFFF",
    font: { name: "Aptos", size: 10, color: "#0F172A" },
    verticalAlignment: "top",
    wrapText: true,
    borders: border,
  };
}

function setWidths(sheet, widths) {
  widths.forEach(([col, width]) => {
    sheet.getRange(`${col}:${col}`).format.columnWidthPx = width;
  });
}

function addSheet(workbook, name, title, subtitle, headers, rows, widths) {
  const sheet = workbook.worksheets.add(name);
  const lastColumn = columnLetter(headers.length - 1);
  addTitle(sheet, title, subtitle, lastColumn);
  sheet.getRange(`A4:${lastColumn}4`).values = [headers];
  if (rows.length > 0) {
    sheet.getRange(`A5:${lastColumn}${4 + rows.length}`).values = rows;
    styleTable(sheet, `A4:${lastColumn}4`, `A5:${lastColumn}${4 + rows.length}`);
  } else {
    sheet.getRange(`A5:${lastColumn}5`).values = [["No rows", ...Array(headers.length - 1).fill("")]];
    styleTable(sheet, `A4:${lastColumn}4`, `A5:${lastColumn}5`);
  }
  if (widths) setWidths(sheet, widths);
  return sheet;
}

function number(value) {
  return typeof value === "number" ? value : Number(value ?? 0);
}

function computeTotals(transactions, income) {
  const totals = {
    source_count: 0,
    transaction_count: transactions.length,
    income_count: income.length,
    statement_amount: 0,
    deductible_amount: 0,
    personal_amount: 0,
    gross_receipts: 0,
    net_deposit: 0,
  };
  for (const tx of transactions) {
    totals.statement_amount += number(tx.amount);
    totals.deductible_amount += number(tx.deductible_staging_amount);
    totals.personal_amount += number(tx.personal_amount);
  }
  for (const item of income) {
    totals.gross_receipts += number(item.gross_receipts);
    totals.net_deposit += number(item.net_deposit);
  }
  return totals;
}

function packageStatus(validation) {
  return validation.warnings.length > 0 ? "User-reviewed" : "CPA-ready";
}

async function buildWorkbookBytes(db, { taxYear, validation }) {
  const sources = listSourceDocuments(db, { taxYear });
  const income = listIncomeItems(db, { taxYear });
  const incomeClassifications = listIncomeClassifications(db, { taxYear });
  // SP3 refund netting: total each refund's amount against the expense category it offsets.
  const refundByTarget = new Map();
  for (const row of incomeClassifications) {
    if (row.nets_against_category) {
      refundByTarget.set(row.nets_against_category, (refundByTarget.get(row.nets_against_category) ?? 0) + number(row.amount));
    }
  }
  const transactions = listTransactions(db, { taxYear });

  // Aggregate classified inflows by income category for the Income_Summary section
  // and the Cover business-income total.
  const incomeCategoryMap = new Map();
  let classifiedBusinessIncome = 0;
  for (const row of incomeClassifications) {
    const key = row.income_category;
    const current = incomeCategoryMap.get(key) ?? { count: 0, amount: 0, line: row.schedule_c_line_staging, included: row.included_in_income, targeted: 0, untargeted: 0 };
    current.count += 1;
    current.amount += number(row.amount);
    if (key === "Refund / reimbursement") {
      if (row.nets_against_category) current.targeted += 1; else current.untargeted += 1;
    }
    incomeCategoryMap.set(key, current);
    if (row.included_in_income === 1) classifiedBusinessIncome += number(row.amount);
  }
  const incomeByTx = new Map(incomeClassifications.map((row) => [row.tx_id, row]));
  const grounding = listGroundingRules(db);
  const reviews = listReviewItems(db);
  const audit = listAuditEvents(db);
  const totals = computeTotals(transactions, income);
  totals.source_count = sources.length;

  // SP3: Cover category subtotal is net of refunds applied across all target categories.
  const totalRefundsApplied = [...refundByTarget.values()].reduce((sum, v) => sum + v, 0);
  const netDeductibleTotal = totals.deductible_amount - totalRefundsApplied;

  const workbook = Workbook.create();

  const cover = workbook.worksheets.add("Cover");
  addTitle(cover, `CPA-Ready Bookkeeping Package - Tax Year ${taxYear}`,
    "Preliminary bookkeeping staging generated from the validated SQLite system of record. Not tax advice.", "D");
  cover.getRange("A4:D4").values = [["Metric", "Value", "Status", "Notes"]];
  cover.getRange("A5:D15").values = [
    ["Package status", packageStatus(validation), validation.status, "CPA-ready requires zero hard blockers."],
    ["Validation run", validation.run_id, validation.status, "See Validation_Summary tab."],
    ["Source documents", totals.source_count, "", "Structured numeric sources of record."],
    ["Transactions", totals.transaction_count, "", "Canonical ledger rows."],
    ["Income rows", totals.income_count, "", "Gross income source rows."],
    ["Open warnings", validation.warnings.length, "", "Open review items, if any."],
    ["Business income (classified, preliminary)", classifiedBusinessIncome, "", "Commission/other inflows classified as business income; excludes transfers, interest, owner contributions, refunds."],
    ["Statement spend", totals.statement_amount, "", "Sum of ledger amounts."],
    ["Category subtotal (pre-CPA, net of refunds)", netDeductibleTotal, "", PRODUCT_SCOPE.subtotals_note],
    ["Personal / non-deductible", totals.personal_amount, "", "Excluded or allocated."],
    ["Not computed by design", PRODUCT_SCOPE.not_computed.join(", "), "",
      "Depreciation/§179, mileage, home office, and 1099-NEC are NOT computed here; the CPA determines these."],
  ];
  styleTable(cover, "A4:D4", "A5:D15");
  cover.getRange("B11:B14").format.numberFormat = currencyFmt;
  setWidths(cover, [["A", 210], ["B", 230], ["C", 110], ["D", 340]]);

  addSheet(workbook, "Source_Inventory", "Source Inventory",
    "Structured source documents of record loaded into SQLite.",
    ["Source ID", "File Name", "Doc Type", "Institution", "Path", "Tax Year", "Rows", "Hash"],
    sources.map((row) => [row.source_id, row.file_name, row.doc_type, row.institution, row.platform, row.tax_year, row.row_count, row.hash]),
    [["A", 180], ["B", 220], ["C", 150], ["D", 130], ["E", 220], ["F", 80], ["G", 70], ["H", 280]]);

  const incomeSheet = addSheet(workbook, "Income_Summary", "Income Summary",
    "Gross income staging from source records.",
    ["Income ID", "Payer", "Platform", "Gross Receipts", "Refunds", "Fees", "Net Deposit", "Tie-out"],
    income.map((row) => [row.income_id, row.payer, row.platform, number(row.gross_receipts), number(row.refunds), number(row.fees), number(row.net_deposit), row.tieout_status]),
    [["A", 190], ["B", 150], ["C", 160], ["D", 120], ["E", 100], ["F", 100], ["G", 120], ["H", 120]]);
  if (income.length > 0) incomeSheet.getRange(`D5:G${4 + income.length}`).format.numberFormat = currencyFmt;

  // Second table: preliminary business income by category from classified inflows.
  const classifiedRows = [...incomeCategoryMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, v]) => {
      let treatment = v.line;
      if (category === "Refund / reimbursement") {
        treatment = v.targeted === 0 ? "Pending netting (SP3)"
          : v.untargeted === 0 ? "Netted into expense categories"
          : "Partially netted (see Expense_Summary)";
      }
      return [category, treatment, v.count, v.amount, v.included === 1 ? "Business income" : "Excluded"];
    });
  const startRow = (income.length > 0 ? 4 + income.length : 5) + 3;
  incomeSheet.getRange(`A${startRow}`).values = [["Preliminary business income by category (from bank/card deposits) — preliminary, pending CPA review"]];
  const headerRow = startRow + 1;
  incomeSheet.getRange(`A${headerRow}:E${headerRow}`).values = [["Income Category", "Schedule C Line / Treatment", "Rows", "Amount", "Counts As"]];
  if (classifiedRows.length > 0) {
    incomeSheet.getRange(`A${headerRow + 1}:E${headerRow + classifiedRows.length}`).values = classifiedRows;
    styleTable(incomeSheet, `A${headerRow}:E${headerRow}`, `A${headerRow + 1}:E${headerRow + classifiedRows.length}`);
    incomeSheet.getRange(`D${headerRow + 1}:D${headerRow + classifiedRows.length}`).format.numberFormat = currencyFmt;
  } else {
    incomeSheet.getRange(`A${headerRow + 1}:E${headerRow + 1}`).values = [["No classified inflows", "", "", "", ""]];
    styleTable(incomeSheet, `A${headerRow}:E${headerRow}`, `A${headerRow + 1}:E${headerRow + 1}`);
  }

  const txSheet = addSheet(workbook, "Transactions_Normalized", "Normalized Transactions",
    "Canonical transaction ledger with preliminary Schedule C staging.",
    ["TX ID", "Date", "Account", "Payee", "Amount", "Direction", "Category", "Business Use %", "Deductible", "Personal", "Schedule C Line", "Grounding ID", "Review Status"],
    transactions.map((row) => {
      // Inflow rows prefer their income classification for Category / Schedule C Line / Review Status.
      const inc = row.direction === "inflow" ? incomeByTx.get(row.tx_id) : null;
      // Netted refunds show their target expense category in the Schedule C Line column.
      const scheduleLine = inc
        ? (inc.nets_against_category ? `Netted → ${inc.nets_against_category}` : inc.schedule_c_line_staging)
        : row.schedule_c_line_staging;
      return [row.tx_id, row.transaction_date, row.account, row.payee, number(row.amount), row.direction, inc ? inc.income_category : row.prelim_category, number(row.business_use_pct), number(row.deductible_staging_amount), number(row.personal_amount), scheduleLine, row.grounding_id, inc ? inc.review_status : row.review_status];
    }),
    [["A", 200], ["B", 95], ["C", 140], ["D", 170], ["E", 100], ["F", 90], ["G", 150], ["H", 110], ["I", 110], ["J", 110], ["K", 220], ["L", 200], ["M", 120]]);
  if (transactions.length > 0) {
    txSheet.getRange(`E5:E${4 + transactions.length}`).format.numberFormat = currencyFmt;
    txSheet.getRange(`H5:H${4 + transactions.length}`).format.numberFormat = percentFmt;
    txSheet.getRange(`I5:J${4 + transactions.length}`).format.numberFormat = currencyFmt;
  }

  const categoryMap = new Map();
  for (const tx of transactions) {
    if (tx.direction !== "outflow") continue; // inflows live in Income_Summary, never Expense_Summary
    const key = tx.prelim_category ?? "Unclassified";
    const current = categoryMap.get(key) ?? { count: 0, statement: 0, deductible: 0, personal: 0, line: tx.schedule_c_line_staging ?? "" };
    current.count += 1;
    current.statement += number(tx.amount);
    current.deductible += number(tx.deductible_staging_amount);
    current.personal += number(tx.personal_amount);
    categoryMap.set(key, current);
  }
  // Include refund target categories even if no outflow rows landed in them; net refunds against gross deductible.
  const expenseCategories = new Set([...categoryMap.keys(), ...refundByTarget.keys()]);
  const categoryRows = [...expenseCategories].sort((a, b) => a.localeCompare(b)).map((category) => {
    const value = categoryMap.get(category) ?? { count: 0, statement: 0, deductible: 0, personal: 0, line: "" };
    const refundsApplied = refundByTarget.get(category) ?? 0;
    const netDeductible = value.deductible - refundsApplied;
    return [category, value.line, value.count, value.statement, value.deductible, refundsApplied, netDeductible, value.personal];
  });
  const expenseSheet = addSheet(workbook, "Expense_Summary", "Expense Category Summary",
    "Preliminary category rollup (outflows only); refunds netted against their target category.",
    ["Category", "Schedule C Line", "Rows", "Statement Amount", "Gross Deductible", "Refunds Applied", "Net Deductible", "Personal"],
    categoryRows,
    [["A", 180], ["B", 240], ["C", 60], ["D", 130], ["E", 120], ["F", 120], ["G", 120], ["H", 120]]);
  if (categoryRows.length > 0) expenseSheet.getRange(`D5:H${4 + categoryRows.length}`).format.numberFormat = currencyFmt;

  addSheet(workbook, "Review_Flags", "Review Flags",
    "Open user, CPA, and system review items.",
    ["Review ID", "Owner", "Severity", "Object Type", "Object ID", "Question", "Reason", "Status"],
    reviews.map((row) => [row.review_id, row.owner, row.severity, row.object_type, row.object_id, row.question, row.reason, row.status]),
    [["A", 180], ["B", 80], ["C", 100], ["D", 130], ["E", 180], ["F", 280], ["G", 320], ["H", 90]]);

  addSheet(workbook, "IRS_Grounding_Log", "IRS Grounding Log",
    "IRS source records backing tax-sensitive staging.",
    ["Grounding ID", "Tax Year", "Rule Area", "Source Doc", "Version", "URL", "Freshness", "Last Checked"],
    grounding.map((row) => [row.grounding_id, row.tax_year, row.rule_area, row.source_doc, row.doc_version_date, row.source_url, row.freshness_status, row.last_checked_at]),
    [["A", 210], ["B", 80], ["C", 170], ["D", 230], ["E", 110], ["F", 380], ["G", 110], ["H", 120]]);

  addSheet(workbook, "Validation_Summary", "Validation Summary",
    `Run ${validation.run_id} - status ${validation.status.toUpperCase()}.`,
    ["Check", "Status", "Severity", "Message"],
    validation.checks.map((row) => [row.check_id, row.status, row.severity, row.message]),
    [["A", 220], ["B", 110], ["C", 100], ["D", 520]]);

  addSheet(workbook, "Audit_Trail", "Audit Trail",
    "System actions that produced package records.",
    ["Event ID", "Actor", "Action", "Input Refs", "Output Refs", "Reason", "Source Hashes"],
    audit.map((row) => [row.event_id, row.actor, row.action, row.input_refs, row.output_refs, row.reason, row.source_hashes]),
    [["A", 220], ["B", 90], ["C", 180], ["D", 160], ["E", 200], ["F", 280], ["H", 260]]);

  // Fail closed on any spreadsheet formula error before the workbook can ship.
  const scan = await workbook.inspect({
    kind: "match",
    searchTerm: "#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A",
    options: { useRegex: true, maxResults: 100 },
    summary: "formula error scan",
  });
  const matches = scan.ndjson.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const errorCount = matches[0]?.matches?.length ?? 0;
  if (errorCount > 0) {
    throw new Error(`Refusing to export workbook with ${errorCount} formula errors.`);
  }

  const blob = await SpreadsheetFile.exportXlsx(workbook);
  return { bytes: Buffer.from(blob.data), totals };
}

async function ensureNotSymlink(path) {
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${path}`);
    if (!entry.isFile()) throw new Error(`Output path must be a regular file: ${path}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function requireSafeDirectory(path) {
  const entry = await lstat(path);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Output directory must be a regular directory: ${path}`);
  }
}

async function safeWriteFile(path, contents) {
  await ensureNotSymlink(path);
  const temporary = join(resolve(path, ".."), `.${randomUUID()}.tmp`);
  const handle = await open(temporary, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function exportPackage(db, { project, taxYear, reportFault } = {}) {
  const validation = await validatePackage(db, { project, taxYear, reportFault });
  if (validation.status !== "passed") {
    return { status: "blocked", validation, artifacts: [] };
  }

  const context = await prepareValidationContext(project, taxYear);
  const outputDir = join(context.project, "output");
  await mkdir(outputDir, { recursive: true });
  await requireSafeDirectory(outputDir);

  const { bytes: workbookBytes, totals } = await buildWorkbookBytes(db, { taxYear: context.taxYear, validation });
  const reportJson = await readFile(join(context.work, "validation_report.json"));
  const reportMarkdown = await readFile(join(context.work, "validation_report.md"));

  const sources = listSourceDocuments(db, { taxYear: context.taxYear });
  const grounding = listGroundingRules(db);

  const workbookName = WORKBOOK_NAME(context.taxYear);
  const artifacts = [
    { name: workbookName, data: workbookBytes },
    { name: "validation_report.json", data: reportJson },
    { name: "validation_report.md", data: reportMarkdown },
  ];

  const manifest = {
    package_run_id: `package_${validation.run_id}`,
    tax_year: context.taxYear,
    package_status: packageStatus(validation),
    validation_status: validation.status,
    validation_run_id: validation.run_id,
    scope: PRODUCT_SCOPE,
    generated_at: new Date().toISOString(),
    grounding_versions: grounding.map((rule) => rule.grounding_id),
    source_documents: sources.map((row) => ({ source_id: row.source_id, file_name: row.file_name, hash: row.hash })),
    totals,
    artifacts: artifacts.map((artifact) => ({ name: artifact.name, sha256: digest(artifact.data), bytes: artifact.data.length })),
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const zipBytes = createZipArchive([...artifacts, { name: MANIFEST_NAME, data: manifestBytes }]);

  // Write the bundle, then the per-file artifacts, then the manifest last so a
  // present manifest always implies a complete output directory.
  await safeWriteFile(join(outputDir, ZIP_NAME(context.taxYear)), zipBytes);
  for (const artifact of artifacts) {
    await safeWriteFile(join(outputDir, artifact.name), artifact.data);
  }
  await safeWriteFile(join(outputDir, MANIFEST_NAME), manifestBytes);

  return { status: "exported", validation, manifest, outputDir };
}
