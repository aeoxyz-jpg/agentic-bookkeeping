import test from "node:test";
import assert from "node:assert/strict";
import {
  GROUNDING_RULES,
  groundingForCategory,
  groundingForRuleArea,
  validateGroundingRules,
} from "../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";

test("GROUNDING_RULES includes required IRS rule areas", () => {
  const ruleAreas = new Set(GROUNDING_RULES.map((rule) => rule.ruleArea));

  assert.equal(ruleAreas.has("schedule-c"), true);
  assert.equal(ruleAreas.has("recordkeeping"), true);
  assert.equal(ruleAreas.has("travel-meals-vehicle"), true);
  assert.equal(ruleAreas.has("home-office"), true);
  assert.equal(ruleAreas.has("small-business-tax-guide"), true);
});

test("validateGroundingRules returns no validation issues", () => {
  assert.deepEqual(validateGroundingRules(), []);
});

test("groundingForCategory routes categories to their IRS rule areas", () => {
  assert.equal(
    groundingForCategory("Business meals").ruleArea,
    "travel-meals-vehicle"
  );
  assert.equal(
    groundingForCategory("Auto expense").ruleArea,
    "travel-meals-vehicle"
  );
  assert.equal(groundingForCategory("Home office").ruleArea, "home-office");
  assert.equal(
    groundingForCategory("Office supplies").ruleArea,
    "small-business-tax-guide"
  );
  assert.equal(
    groundingForCategory("Unknown Category").ruleArea,
    "schedule-c"
  );
});

test("groundingForRuleArea returns IRS source URLs", () => {
  assert.equal(
    groundingForRuleArea("recordkeeping").sourceUrl.startsWith("https://www.irs.gov/"),
    true
  );
});
