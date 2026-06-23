import test from "node:test";
import assert from "node:assert/strict";
import { createId, classifyReviewRisk } from "../../skills/agentic-bookkeeping/scripts/lib/bookkeeping-schema.mjs";
import { GROUNDING_RULES, groundingForCategory } from "../../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";
import { createBookkeepingStore, insertGroundingRules, listGroundingRules } from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";

test("skill bundled engine libraries are importable", () => {
  assert.equal(createId("tx", ["2025", "Amex", "Google Ads"]), "tx_2025_amex_google_ads");
  assert.equal(classifyReviewRisk({ taxCategory: "Home office", businessUsePct: 100, amount: 250 }).owner, "cpa");
  assert.equal(groundingForCategory("Business meals").ruleArea, "travel-meals-vehicle");
});

test("skill sqlite library can load grounding rules", () => {
  const db = createBookkeepingStore(":memory:");
  try {
    insertGroundingRules(db, GROUNDING_RULES);
    assert.equal(
      listGroundingRules(db, { taxYear: 2025 }).length,
      GROUNDING_RULES.filter((rule) => rule.taxYear === 2025).length
    );
  } finally {
    db.close();
  }
});
