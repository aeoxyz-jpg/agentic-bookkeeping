import test from "node:test";
import assert from "node:assert/strict";
import { inventoryRecords } from "../../skills/agentic-bookkeeping/scripts/lib/package-validation.mjs";

const HASH = "a".repeat(64);
const H2 = "b".repeat(64);
const raw = (path, ext, numericEligible) => ({ path, hash: HASH, size: 10, ext, numericEligible });

test("inventoryRecords accepts an ineligible raw source with an eligible canonical sibling", () => {
  const records = inventoryRecords({ sources: [
    { ...raw("sources/bank/chase.csv", ".csv", false) },
    { path: "sources/bank/chase.canonical.csv", hash: H2, size: 10, ext: ".csv", numericEligible: true },
  ]});
  assert.equal(records.length, 2);
});

test("inventoryRecords accepts an ineligible raw .xlsx superseded by a .canonical.csv", () => {
  const records = inventoryRecords({ sources: [
    { ...raw("sources/cards/amex.xlsx", ".xlsx", false) },
    { path: "sources/cards/amex.canonical.csv", hash: H2, size: 10, ext: ".csv", numericEligible: true },
  ]});
  assert.equal(records.length, 2);
});

test("inventoryRecords still rejects an ineligible structured source with no canonical sibling", () => {
  assert.throws(
    () => inventoryRecords({ sources: [raw("sources/bank/chase.csv", ".csv", false)] }),
    /Inventory eligibility, extension, or category is invalid/
  );
});

test("inventoryRecords accepts a lone eligible canonical file", () => {
  const records = inventoryRecords({ sources: [
    { path: "sources/cards/amex.canonical.csv", hash: HASH, size: 10, ext: ".csv", numericEligible: true },
  ]});
  assert.equal(records.length, 1);
});

test("inventoryRecords still rejects an extension mismatch", () => {
  assert.throws(
    () => inventoryRecords({ sources: [raw("sources/bank/chase.csv", ".xlsx", true)] }),
    /Inventory eligibility, extension, or category is invalid/
  );
});

test("inventoryRecords rejects a canonical file that is itself marked ineligible", () => {
  assert.throws(() => inventoryRecords({ sources: [
    { path: "sources/bank/chase.canonical.csv", hash: HASH, size: 10, ext: ".csv", numericEligible: false },
  ]}), /Inventory eligibility, extension, or category is invalid/);
});

test("inventoryRecords rejects a raw source whose canonical sibling is also ineligible", () => {
  assert.throws(() => inventoryRecords({ sources: [
    { path: "sources/bank/chase.csv", hash: HASH, size: 10, ext: ".csv", numericEligible: false },
    { path: "sources/bank/chase.canonical.csv", hash: H2, size: 10, ext: ".csv", numericEligible: false },
  ]}), /Inventory eligibility, extension, or category is invalid/);
});
