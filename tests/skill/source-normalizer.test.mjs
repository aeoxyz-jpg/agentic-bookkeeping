import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeDate, normalizeAmount, normalizeDirection,
  accountInfoForFile, normalizeRows, isRecognizedAccountFile,
} from "../../skills/agentic-bookkeeping/scripts/lib/source-normalizer.mjs";

test("normalizeDate accepts the dataset's mixed formats", () => {
  assert.equal(normalizeDate("2025-06-09"), "2025-06-09");
  assert.equal(normalizeDate("06/06/25"), "2025-06-06");
  assert.equal(normalizeDate("Aug 18, 2025"), "2025-08-18");
  assert.equal(normalizeDate("Jun 17, 2025"), "2025-06-17");
  assert.throws(() => normalizeDate("not-a-date"), /Unparseable date/);
});

test("normalizeAmount strips $/commas and returns absolute 2-decimal string", () => {
  assert.equal(normalizeAmount("$9,499.13"), "9499.13");
  assert.equal(normalizeAmount("10778.32"), "10778.32");
  assert.equal(normalizeAmount("-6892.03"), "6892.03");
  assert.equal(normalizeAmount("$99.76"), "99.76");
  assert.throws(() => normalizeAmount(""), /Unparseable amount/);
  assert.throws(() => normalizeAmount("n/a"), /Unparseable amount/);
});

test("normalizeDirection maps credit/debit to inflow/outflow", () => {
  assert.equal(normalizeDirection("credit"), "inflow");
  assert.equal(normalizeDirection("debit"), "outflow");
  assert.throws(() => normalizeDirection("xfer"), /Unknown direction/);
});

test("accountInfoForFile derives account stem and source kind", () => {
  assert.deepEqual(accountInfoForFile("checking.csv"), { account: "checking", kind: "bank" });
  assert.deepEqual(accountInfoForFile("savings.csv"), { account: "savings", kind: "bank" });
  assert.deepEqual(accountInfoForFile("business_cc.csv"), { account: "business_cc", kind: "cards" });
  assert.deepEqual(accountInfoForFile("personal_cc.csv"), { account: "personal_cc", kind: "cards" });
  assert.throws(() => accountInfoForFile("mileage_log.csv"), /not a recognized transaction account/);
});

test("isRecognizedAccountFile distinguishes transaction accounts from evidence", () => {
  assert.equal(isRecognizedAccountFile("checking.csv"), true);
  assert.equal(isRecognizedAccountFile("business_cc.csv"), true);
  assert.equal(isRecognizedAccountFile("mileage_log.csv"), false);
  assert.equal(isRecognizedAccountFile("asset_log.csv"), false);
});

test("normalizeRows maps dataset headers to canonical rows with carry-through", () => {
  const csv =
    "﻿txn_id,txn_date,post_date,amount,direction,vendor,category,memo,check_number,cleared_status\n" +
    'llc1-T00001,"Aug 18, 2025","Aug 18, 2025","$9,499.13",credit,Brokerage Net Check,Gross receipts,COMMISSION,,cleared\n' +
    "llc1-T00031,2025-01-07,2025-01-07,$99.76,debit,Amazon,Office expense,Amazon - Office,,cleared\n";
  const rows = normalizeRows(csv, "checking.csv");
  assert.deepEqual(rows[0], {
    date: "2025-08-18", post_date: "2025-08-18", amount: "9499.13",
    account: "checking", payee: "Brokerage Net Check", direction: "inflow",
    external_txn_id: "llc1-T00001", category: "Gross receipts", memo: "COMMISSION",
  });
  assert.equal(rows[1].direction, "outflow");
  assert.equal(rows[1].external_txn_id, "llc1-T00031");
});
