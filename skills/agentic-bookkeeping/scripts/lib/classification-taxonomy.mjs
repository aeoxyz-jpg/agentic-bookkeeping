// Single source of truth for proposal-category taxonomy: category -> Schedule C line
// and category -> grounding rule-area. Consumed by proposal-importer (writer) and
// package-validation (checker) so they cannot diverge. Year-stable: rule-areas are
// abstract; the concrete IRS document is resolved per tax year via irs-grounding.
import { groundingForRuleArea } from "./irs-grounding.mjs";
import { CLASSIFICATION_CATEGORIES } from "./classification-tasks.mjs";

export const CLASSIFICATION_SCHEDULE_LINE = Object.freeze({
  Advertising: "Schedule C - Advertising",
  "Commissions and fees": "Schedule C - Commissions and fees",
  "Contract labor": "Schedule C - Contract labor",
  Insurance: "Schedule C - Insurance (other than health)",
  "Legal and professional services": "Schedule C - Legal and professional services",
  "Office/software": "Schedule C - Office expense",
  Supplies: "Schedule C - Supplies",
  Travel: "Schedule C - Travel",
  Meals: "Schedule C - Meals",
  "Car and truck": "Schedule C - Car and truck expenses",
  "Phone and internet": "Schedule C - Utilities / phone",
  "Dues and licenses": "Schedule C - Taxes and licenses",
  "Assets/equipment review": "Asset / depreciation / Section 179 review",
  "Home office worksheet": "Home office worksheet / CPA review",
  "Personal/non-deductible": "Exclude from business expenses",
  "Other / CPA classify": "CPA classify",
  "Car & truck": "Schedule C - Car and truck expenses",
  "Commissions paid": "Schedule C - Commissions and fees",
  "Legal & professional": "Schedule C - Legal and professional services",
  "Office expense": "Schedule C - Office expense",
  "Owner draw (non-deductible)": "Exclude from business expenses",
  Personal: "Exclude from business expenses",
  "Personal (non-deductible)": "Exclude from business expenses",
  "Commissions & fees": "Schedule C - Commissions and fees",
  Other: "Schedule C - Other expenses",
  "Rent-other": "Schedule C - Rent or lease (other)",
  Telephone: "Schedule C - Utilities / phone",
});

// Flattened from the historical GROUNDING_CATEGORY + CATEGORY_TO_RULE_AREA logic; faithful
// per category (canonical behavior unchanged). Aliases keep their derived area.
export const CLASSIFICATION_RULE_AREA = Object.freeze({
  Advertising: "schedule-c",
  "Commissions and fees": "schedule-c",
  "Contract labor": "schedule-c",
  Insurance: "small-business-tax-guide",
  "Legal and professional services": "small-business-tax-guide",
  "Office/software": "small-business-tax-guide",
  Supplies: "small-business-tax-guide",
  Travel: "travel-meals-vehicle",
  Meals: "travel-meals-vehicle",
  "Car and truck": "travel-meals-vehicle",
  "Phone and internet": "small-business-tax-guide",
  "Dues and licenses": "small-business-tax-guide",
  "Assets/equipment review": "small-business-tax-guide",
  "Home office worksheet": "home-office",
  "Personal/non-deductible": "recordkeeping",
  "Other / CPA classify": "schedule-c",
  "Car & truck": "schedule-c",
  "Commissions paid": "schedule-c",
  "Legal & professional": "schedule-c",
  "Office expense": "schedule-c",
  "Owner draw (non-deductible)": "schedule-c",
  Personal: "recordkeeping",
  "Personal (non-deductible)": "recordkeeping",
  "Commissions & fees": "schedule-c",
  Other: "schedule-c",
  "Rent-other": "schedule-c",
  Telephone: "schedule-c",
});

export function expectedGroundingForCategory(category, taxYear) {
  return groundingForRuleArea(CLASSIFICATION_RULE_AREA[category] ?? "schedule-c", taxYear);
}

// --- Income side (SP2) ---------------------------------------------------
// Inflow categories. Inclusion in business income is DERIVED from the category,
// never proposed by the agent. Only Business income is included; transfers,
// owner contributions, interest, and refunds are excluded (refunds are held for
// SP3 netting). Rule-areas are abstract; the IRS document resolves per tax year.
export const INCOME_CATEGORIES = Object.freeze([
  "Business income", "Internal transfer", "Owner contribution",
  "Interest income", "Refund / reimbursement", "Other / CPA classify",
]);

export const INCOME_SCHEDULE_LINE = Object.freeze({
  "Business income": "Schedule C - Gross receipts (Line 1)",
  "Internal transfer": "Exclude - account transfer",
  "Owner contribution": "Exclude - owner capital contribution",
  "Interest income": "Exclude - non-business (1040 Sch B)",
  "Refund / reimbursement": "Pending netting (SP3)",
  "Other / CPA classify": "CPA classify",
});

export const INCOME_INCLUSION = Object.freeze({
  "Business income": true,
  "Internal transfer": false,
  "Owner contribution": false,
  "Interest income": false,
  "Refund / reimbursement": false,
  "Other / CPA classify": false,
});

export const INCOME_RULE_AREA = Object.freeze({
  "Business income": "schedule-c",
  "Internal transfer": "recordkeeping",
  "Owner contribution": "recordkeeping",
  "Interest income": "recordkeeping",
  "Refund / reimbursement": "recordkeeping",
  "Other / CPA classify": "schedule-c",
});

export function expectedGroundingForIncomeCategory(category, taxYear) {
  return groundingForRuleArea(INCOME_RULE_AREA[category] ?? "schedule-c", taxYear);
}

// --- Refund netting targets (SP3) ----------------------------------------
// A refund may net against a real, deductible expense category. Exclude
// non-deductible / staging categories that cannot meaningfully receive a refund.
const REFUND_TARGET_EXCLUDED = new Set([
  "Personal/non-deductible", "Personal", "Personal (non-deductible)",
  "Owner draw (non-deductible)", "Other / CPA classify", "Other",
]);

export const REFUND_TARGET_CATEGORIES = Object.freeze(
  CLASSIFICATION_CATEGORIES.filter((category) => !REFUND_TARGET_EXCLUDED.has(category))
);

export function isValidRefundTarget(category) {
  return typeof category === "string" && category !== "" && REFUND_TARGET_CATEGORIES.includes(category);
}
