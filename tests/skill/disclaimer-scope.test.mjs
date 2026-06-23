import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("disclaimer enumerates the non-computed tax figures", async () => {
  const text = (await readFile(
    "skills/agentic-bookkeeping/references/disclaimer.md", "utf8",
  )).toLowerCase();
  for (const term of ["depreciation", "mileage", "home office", "1099"]) {
    assert.ok(text.includes(term), `disclaimer must mention ${term}`);
  }
  assert.ok(text.includes("subtotal") || text.includes("not final"),
    "disclaimer must clarify subtotals are not final deductions");
});
