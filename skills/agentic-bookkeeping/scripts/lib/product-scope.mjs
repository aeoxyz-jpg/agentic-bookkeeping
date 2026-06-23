// Single source of truth for the shipped product boundary (Option A).
// This skill organizes transactions and hands off to a CPA. It deliberately
// does NOT compute final tax figures that require tax-law judgment.
export const PRODUCT_SCOPE = Object.freeze({
  product: "transaction-organizer-cpa-handoff",
  computes_final_tax_figures: false,
  not_computed: Object.freeze([
    "depreciation",
    "section_179",
    "mileage_deduction",
    "home_office_deduction",
    "form_1099_nec",
  ]),
  subtotals_note:
    "Schedule C category subtotals are preliminary aggregations for CPA review, not final deductions.",
});
