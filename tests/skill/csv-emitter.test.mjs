import test from "node:test";
import assert from "node:assert/strict";
import { buildCategorizedRows, buildScheduleCRows, toCSV, applyProposalOverrides } from "../../skills/agentic-bookkeeping/scripts/lib/csv-emitter.mjs";

const rows = [
  { external_ref: "llc1-T00002", account: "checking", transaction_date: "2025-08-14", post_date: "2025-08-14", amount: 10778.32, direction: "inflow", payee: "Brokerage Net Check", prelim_category: "Gross receipts" },
  { external_ref: "llc1-T00001", account: "checking", transaction_date: "2025-08-18", post_date: "2025-08-18", amount: 9499.13, direction: "inflow", payee: "Brokerage Net Check", prelim_category: "Gross receipts" },
  { external_ref: "llc1-T00031", account: "checking", transaction_date: "2025-01-07", post_date: "2025-01-07", amount: 99.76, direction: "outflow", payee: "Amazon", prelim_category: "Office expense" },
  { external_ref: "llc1-T00569", account: "personal_cc", transaction_date: "2025-01-04", post_date: "2025-01-04", amount: 63.91, direction: "outflow", payee: "Trader Joes", prelim_category: "Personal" },
  { external_ref: "llc1-T00600", account: "personal_cc", transaction_date: "2025-02-01", post_date: "2025-02-01", amount: 50.00, direction: "outflow", payee: "Costco", prelim_category: "Personal (non-deductible)" },
];

test("buildCategorizedRows: sorted by txn_id, credit/debit, derived flags", () => {
  const out = buildCategorizedRows(rows, "llc1");
  assert.deepEqual(out.map((r) => r.txn_id), ["llc1-T00001", "llc1-T00002", "llc1-T00031", "llc1-T00569", "llc1-T00600"]);
  const first = out[0];
  assert.equal(first.llc_id, "llc1");
  assert.equal(first.account, "checking");
  assert.equal(first.amount, "9499.13");
  assert.equal(first.direction, "credit");
  assert.equal(first.vendor_raw, "Brokerage Net Check");
  assert.equal(first.line_item, "Gross receipts");
  assert.equal(first.deductible_pct, "100");
  assert.equal(first.is_personal, "false");
  assert.equal(first.is_owner_draw, "false");
  assert.equal(first.needs_accountant_decision, "false");
  assert.equal(first.confidence, "high");
  const debit = out.find((r) => r.txn_id === "llc1-T00031");
  assert.equal(debit.direction, "debit");
  const personalNd = out.find((r) => r.txn_id === "llc1-T00600");
  assert.equal(personalNd.is_personal, "true");
  const personalPlain = out.find((r) => r.txn_id === "llc1-T00569");
  assert.equal(personalPlain.is_personal, "false");
});

test("buildScheduleCRows: only Schedule C line_items, sorted, formula-A deductible", () => {
  const sc = buildScheduleCRows(rows);
  assert.deepEqual(sc.map((r) => r.line_item), ["Gross receipts", "Office expense"]);
  const gr = sc.find((r) => r.line_item === "Gross receipts");
  assert.equal(gr.line_number, "1");
  assert.equal(gr.total_amount, "20277.45");
  assert.equal(gr.txn_count, "2");
  assert.equal(gr.deductible_amount, "20277.45");
  assert.equal(gr.notes, "");
  const oe = sc.find((r) => r.line_item === "Office expense");
  assert.equal(oe.line_number, "18"); // IRS Schedule C line 18 (Office expense)
  assert.equal(oe.total_amount, "99.76");
});

test("toCSV serializes header + rows with quoting", () => {
  const csv = toCSV(["a", "b"], [{ a: "x", b: "y,z" }]);
  assert.equal(csv, 'a,b\nx,"y,z"\n');
});

test("applyProposalOverrides replaces prelim_category by tx_id when a proposal exists", () => {
  const storeRows = [
    { tx_id: "tx_1", external_ref: "llc1-T1", prelim_category: "Other / CPA classify" },
    { tx_id: "tx_2", external_ref: "llc1-T2", prelim_category: "Advertising" },
  ];
  const proposalByTx = new Map([["tx_1", "Personal (non-deductible)"]]);
  const out = applyProposalOverrides(storeRows, proposalByTx);
  assert.equal(out[0].prelim_category, "Personal (non-deductible)"); // overridden
  assert.equal(out[1].prelim_category, "Advertising");               // unchanged (no proposal)
  assert.equal(storeRows[0].prelim_category, "Other / CPA classify"); // input not mutated
});
