import test from "node:test";
import assert from "node:assert/strict";
import { PRODUCT_SCOPE } from "../../skills/agentic-bookkeeping/scripts/lib/product-scope.mjs";

test("product scope declares organizer handoff, not a tax computer", () => {
  assert.equal(PRODUCT_SCOPE.product, "transaction-organizer-cpa-handoff");
  assert.equal(PRODUCT_SCOPE.computes_final_tax_figures, false);
});

test("product scope enumerates the four non-computed engines", () => {
  for (const item of ["depreciation", "section_179", "mileage_deduction", "home_office_deduction", "form_1099_nec"]) {
    assert.ok(PRODUCT_SCOPE.not_computed.includes(item), `missing ${item}`);
  }
});

test("product scope carries the subtotal caveat", () => {
  assert.match(PRODUCT_SCOPE.subtotals_note, /preliminary/i);
  assert.match(PRODUCT_SCOPE.subtotals_note, /not final/i);
});
