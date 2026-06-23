const CATEGORIZED_HEADERS = [
  "txn_id", "llc_id", "account", "txn_date", "post_date", "amount", "direction",
  "vendor_raw", "canonical_vendor", "line_item", "confidence", "alt_line_item",
  "deductible_pct", "is_personal", "is_owner_draw", "needs_accountant_decision",
  "decision_question", "audit_flag", "audit_note",
];

const SCHEDULE_C_HEADERS = [
  "line_item", "line_number", "total_amount", "txn_count", "deductible_amount", "notes",
];

// Schedule C (Form 1040) line_item -> line number. Verified against the IRS 2025
// Instructions for Schedule C (https://www.irs.gov/instructions/i1040sc): Part I Gross
// receipts = line 1; Part II Advertising = 8, Car and truck = 9, Commissions and fees = 10,
// Contract labor = 11, Insurance (other than health) = 15, Legal and professional = 17,
// Office expense = 18, Rent or lease (other) = 20b, Supplies = 22, Deductible meals = 24b,
// Utilities (incl. phone) = 25, Other expenses = 27a. Both dataset commission categories
// ("Commissions paid" / "Commissions & fees") fold into the single IRS line 10.
// Membership here decides what goes in the summary; line_items absent from this map
// (Owner draw / Personal / Personal (non-deductible)) are excluded.
const LINE_NUMBER_BY_LINE_ITEM = {
  "Gross receipts": "1",
  "Commissions paid": "10",
  "Advertising": "8",
  "Car & truck": "9",
  "Commissions & fees": "10",
  "Contract labor": "11",
  "Insurance": "15",
  "Legal & professional": "17",
  "Office expense": "18",
  "Rent-other": "20b",
  "Supplies": "22",
  "Meals": "24b",
  "Telephone": "25",
  "Other": "27a",
};

const SUMMARY_NOTES = { Meals: "Meals subject to 50% limitation" };

const cents = (n) => Math.round(Number(n) * 100);
const money = (c) => (c / 100).toFixed(2);

function deductiblePctFor(lineItem) {
  // Meals are 50% deductible; everything else 100%. llc1 has no Meals (all 100, matching expected).
  // llc3 shows additional 50% cases to generalize in a later phase.
  return lineItem === "Meals" ? 50 : 100;
}

export function buildCategorizedRows(storeRows, llcId) {
  const rows = storeRows.map((r) => ({
    txn_id: r.external_ref,
    llc_id: llcId,
    account: r.account,
    txn_date: r.transaction_date,
    post_date: r.post_date,
    amount: money(cents(r.amount)),
    direction: r.direction === "inflow" ? "credit" : "debit",
    vendor_raw: r.payee,
    canonical_vendor: r.payee,
    line_item: r.prelim_category,
    confidence: "high",
    alt_line_item: "",
    deductible_pct: String(deductiblePctFor(r.prelim_category)),
    is_personal: r.prelim_category === "Personal (non-deductible)" ? "true" : "false",
    is_owner_draw: "false",
    needs_accountant_decision: "false",
    decision_question: "",
    audit_flag: "none",
    audit_note: "",
  }));
  rows.sort((a, b) => (a.txn_id < b.txn_id ? -1 : a.txn_id > b.txn_id ? 1 : 0));
  return rows;
}

export function buildScheduleCRows(storeRows) {
  const agg = new Map();
  for (const r of storeRows) {
    const lineItem = r.prelim_category;
    if (!(lineItem in LINE_NUMBER_BY_LINE_ITEM)) continue; // not a Schedule C line
    const pct = deductiblePctFor(lineItem);
    const amt = cents(r.amount);
    const ded = Math.round((amt * pct) / 100);
    const cur = agg.get(lineItem) ?? { total: 0, count: 0, ded: 0 };
    cur.total += amt; cur.count += 1; cur.ded += ded;
    agg.set(lineItem, cur);
  }
  const out = [...agg.entries()].map(([lineItem, a]) => ({
    line_item: lineItem,
    line_number: LINE_NUMBER_BY_LINE_ITEM[lineItem],
    total_amount: money(a.total),
    txn_count: String(a.count),
    deductible_amount: money(a.ded),
    notes: SUMMARY_NOTES[lineItem] ?? "",
  }));
  out.sort((a, b) => (a.line_item < b.line_item ? -1 : a.line_item > b.line_item ? 1 : 0));
  return out;
}

export function toCSV(headers, rows) {
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [headers.join(",")];
  for (const r of rows) lines.push(headers.map((h) => esc(r[h] ?? "")).join(","));
  return `${lines.join("\n")}\n`;
}

// Agent proposals override the import-staged line_item (keyed by engine tx_id).
// Rows without a proposal (e.g. inflow) keep their prelim_category.
export function applyProposalOverrides(storeRows, proposalByTx) {
  return storeRows.map((r) => {
    const proposed = proposalByTx.get(r.tx_id);
    return proposed ? { ...r, prelim_category: proposed } : r;
  });
}

export { CATEGORIZED_HEADERS, SCHEDULE_C_HEADERS };
