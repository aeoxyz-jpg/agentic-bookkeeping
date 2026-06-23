import test from "node:test";
import assert from "node:assert/strict";
import {
  CLASSIFICATION_SCHEDULE_LINE,
  CLASSIFICATION_RULE_AREA,
  expectedGroundingForCategory,
  INCOME_CATEGORIES, INCOME_SCHEDULE_LINE, INCOME_INCLUSION,
  expectedGroundingForIncomeCategory,
  REFUND_TARGET_CATEGORIES, isValidRefundTarget,
} from "../../skills/agentic-bookkeeping/scripts/lib/classification-taxonomy.mjs";
import { CLASSIFICATION_CATEGORIES } from "../../skills/agentic-bookkeeping/scripts/lib/classification-tasks.mjs";

test("every proposal category has a schedule line and a rule area (no gaps)", () => {
  for (const c of CLASSIFICATION_CATEGORIES) {
    assert.ok(CLASSIFICATION_SCHEDULE_LINE[c], `missing schedule line for ${c}`);
    assert.ok(CLASSIFICATION_RULE_AREA[c], `missing rule area for ${c}`);
  }
  for (const k of Object.keys(CLASSIFICATION_SCHEDULE_LINE)) assert.ok(CLASSIFICATION_CATEGORIES.includes(k), `extra schedule-line key ${k}`);
  for (const k of Object.keys(CLASSIFICATION_RULE_AREA)) assert.ok(CLASSIFICATION_CATEGORIES.includes(k), `extra rule-area key ${k}`);
});

test("schedule-line values are the canonical Schedule C lines (snapshot of key + alias entries)", () => {
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Advertising"], "Schedule C - Advertising");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Office/software"], "Schedule C - Office expense");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Personal/non-deductible"], "Exclude from business expenses");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Other / CPA classify"], "CPA classify");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Personal (non-deductible)"], "Exclude from business expenses");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Office expense"], "Schedule C - Office expense");
  assert.equal(CLASSIFICATION_SCHEDULE_LINE["Telephone"], "Schedule C - Utilities / phone");
});

test("rule areas match the existing derivation", () => {
  assert.equal(CLASSIFICATION_RULE_AREA["Advertising"], "schedule-c");
  assert.equal(CLASSIFICATION_RULE_AREA["Meals"], "travel-meals-vehicle");
  assert.equal(CLASSIFICATION_RULE_AREA["Office/software"], "small-business-tax-guide");
  assert.equal(CLASSIFICATION_RULE_AREA["Personal/non-deductible"], "recordkeeping");
  assert.equal(CLASSIFICATION_RULE_AREA["Personal (non-deductible)"], "recordkeeping");
  assert.equal(CLASSIFICATION_RULE_AREA["Home office worksheet"], "home-office");
});

test("expectedGroundingForCategory resolves a valid IRS grounding per category", () => {
  for (const c of CLASSIFICATION_CATEGORIES) {
    const g = expectedGroundingForCategory(c, 2025);
    assert.ok(g && g.groundingId, `no grounding for ${c}`);
    assert.equal(g.ruleArea, CLASSIFICATION_RULE_AREA[c]);
  }
  assert.equal(expectedGroundingForCategory("Personal (non-deductible)", 2025).groundingId, "irs_recordkeeping_page");
  assert.equal(expectedGroundingForCategory("Advertising", 2025).groundingId, "irs_2025_schedule_c_instructions");
});

test("income taxonomy covers all six categories with derived inclusion", () => {
  assert.deepEqual(INCOME_CATEGORIES, [
    "Business income", "Internal transfer", "Owner contribution",
    "Interest income", "Refund / reimbursement", "Other / CPA classify",
  ]);
  for (const category of INCOME_CATEGORIES) {
    assert.equal(typeof INCOME_SCHEDULE_LINE[category], "string", `${category} has a line`);
    assert.equal(typeof INCOME_INCLUSION[category], "boolean", `${category} has inclusion`);
  }
  assert.equal(INCOME_INCLUSION["Business income"], true);
  assert.equal(INCOME_INCLUSION["Internal transfer"], false);
  assert.equal(INCOME_INCLUSION["Interest income"], false);
  assert.equal(INCOME_INCLUSION["Refund / reimbursement"], false);
  assert.equal(INCOME_SCHEDULE_LINE["Business income"], "Schedule C - Gross receipts (Line 1)");
});

test("expectedGroundingForIncomeCategory resolves a fresh IRS rule for each category", () => {
  for (const category of INCOME_CATEGORIES) {
    const grounding = expectedGroundingForIncomeCategory(category, 2025);
    assert.ok(grounding && grounding.ruleArea, `${category} resolves a grounding rule area`);
  }
});

test("refund targets are real deductible expense categories, excluding personal/staging", () => {
  assert.ok(isValidRefundTarget("Office/software"));
  assert.ok(isValidRefundTarget("Advertising"));
  assert.ok(isValidRefundTarget("Travel"));
  for (const excluded of ["Personal/non-deductible", "Personal", "Personal (non-deductible)", "Owner draw (non-deductible)", "Other / CPA classify", "Other"]) {
    assert.equal(isValidRefundTarget(excluded), false, `${excluded} must not be a valid refund target`);
  }
  assert.equal(isValidRefundTarget(""), false);
  assert.equal(isValidRefundTarget("Not A Category"), false);
  assert.ok(REFUND_TARGET_CATEGORIES.length > 0);
  assert.ok(REFUND_TARGET_CATEGORIES.every((c) => !["Personal/non-deductible", "Other / CPA classify"].includes(c)));
});
