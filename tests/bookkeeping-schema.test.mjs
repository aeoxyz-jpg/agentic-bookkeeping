import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyReviewRisk,
  createId,
  PACKAGE_STATUS,
  scheduleLineForCategory,
} from "../skills/agentic-bookkeeping/scripts/lib/bookkeeping-schema.mjs";

test("classifyReviewRisk flags meals, vehicle, assets, phone, and personal rows", () => {
  assert.equal(
    classifyReviewRisk({
      taxCategory: "Business meals",
      businessUsePct: 50,
      amount: 112.75,
    }).requiresReview,
    true
  );
  assert.equal(
    classifyReviewRisk({
      taxCategory: "Auto expense",
      businessUsePct: 65,
      amount: 62.45,
    }).owner,
    "cpa"
  );
  assert.equal(
    classifyReviewRisk({
      taxCategory: "Equipment",
      businessUsePct: 100,
      amount: 1299,
    }).requiresReview,
    true
  );
  assert.equal(
    classifyReviewRisk({
      taxCategory: "Phone and internet",
      businessUsePct: 70,
      amount: 146.38,
    }).requiresReview,
    true
  );
  assert.equal(
    classifyReviewRisk({
      taxCategory: "Personal",
      businessUsePct: 0,
      amount: 22.99,
    }).owner,
    "user"
  );
  assert.deepEqual(
    classifyReviewRisk({
      taxCategory: "Home office",
      businessUsePct: 100,
      amount: 250,
    }),
    {
      requiresReview: true,
      owner: "cpa",
      reason:
        "Home office is a high-risk Schedule C staging area and requires CPA review.",
    }
  );
});

test("classifyReviewRisk flags negative amounts as credits or refunds", () => {
  const risk = classifyReviewRisk({
    taxCategory: "Office supplies",
    businessUsePct: 100,
    amount: -42.99,
  });

  assert.equal(risk.requiresReview, true);
  assert.match(risk.reason, /refund|credit/i);
});

test("classifyReviewRisk requires CPA review for unmapped categories", () => {
  const risk = classifyReviewRisk({
    taxCategory: "Unknown Category",
    businessUsePct: 100,
    amount: 50,
  });

  assert.equal(risk.requiresReview, true);
  assert.equal(risk.owner, "cpa");
  assert.match(risk.reason, /unmapped category requires CPA classification/i);
});

test("scheduleLineForCategory returns stable Schedule C staging labels", () => {
  assert.equal(scheduleLineForCategory("Advertising"), "Schedule C - Advertising");
  assert.equal(
    scheduleLineForCategory("Business meals"),
    "Schedule C - Meals, staged at 50%"
  );
  assert.equal(
    scheduleLineForCategory("Home office"),
    "Home office worksheet / CPA review"
  );
  assert.equal(scheduleLineForCategory("Unknown Category"), "CPA classify");
});

test("createId is deterministic and URL-safe enough for local records", () => {
  assert.equal(
    createId("tx", ["Amex_Blue_Business", 5, "STAPLES 1842"]),
    "tx_amex_blue_business_5_staples_1842"
  );
});

test("package status constants are stable", () => {
  assert.deepEqual(PACKAGE_STATUS, {
    DRAFT: "Draft",
    USER_REVIEWED: "User-reviewed",
    CPA_READY: "CPA-ready",
  });
});
