import test from "node:test";
import assert from "node:assert/strict";
import { diffTable } from "../../skills/agentic-bookkeeping/scripts/lib/csv-verifier.mjs";

const DET = ["txn_id", "amount", "line_item"];
const JUDG = ["canonical_vendor"];

test("diffTable: deterministic columns must match (numeric-normalized), judgment columns ignored", () => {
  const expected =
    "txn_id,amount,line_item,canonical_vendor\nllc1-T1,100.00,Office expense,Amazon\n";
  const actual =
    "txn_id,amount,line_item,canonical_vendor\nllc1-T1,100,Office expense,AMZN\n";
  const r = diffTable(expected, actual, { key: "txn_id", deterministic: DET, tolerant: JUDG });
  assert.equal(r.ok, true, JSON.stringify(r.differences));
});

test("diffTable: reports deterministic mismatch", () => {
  const expected = "txn_id,amount,line_item\nllc1-T1,100.00,Office expense\n";
  const actual = "txn_id,amount,line_item\nllc1-T1,100.00,Supplies\n";
  const r = diffTable(expected, actual, { key: "txn_id", deterministic: ["amount", "line_item"], tolerant: [] });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r.differences), /line_item/);
});

test("diffTable: reports missing/extra rows", () => {
  const expected = "txn_id,amount\nllc1-T1,1.00\nllc1-T2,2.00\n";
  const actual = "txn_id,amount\nllc1-T1,1.00\n";
  const r = diffTable(expected, actual, { key: "txn_id", deterministic: ["amount"], tolerant: [] });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r.differences), /llc1-T2/);
});
