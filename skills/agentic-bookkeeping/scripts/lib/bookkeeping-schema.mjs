export const PACKAGE_STATUS = Object.freeze({
  DRAFT: "Draft",
  USER_REVIEWED: "User-reviewed",
  CPA_READY: "CPA-ready",
});

export const REVIEW_OWNER = Object.freeze({
  USER: "user",
  CPA: "cpa",
  SYSTEM: "system",
});

export const REVIEW_STATUS = Object.freeze({
  OPEN: "open",
  ANSWERED: "answered",
  DISPOSITIONED: "dispositioned",
});

export const EVIDENCE_STATUS = Object.freeze({
  MATCHED: "matched",
  MISSING: "missing",
  AMBIGUOUS: "ambiguous",
  DUPLICATE_RISK: "duplicate-risk",
  NOT_REQUIRED_BUT_HELPFUL: "not-required-but-helpful",
});

const SCHEDULE_LINE_BY_CATEGORY = Object.freeze({
  "Accounting software": "Schedule C - Office / software, CPA classify",
  Advertising: "Schedule C - Advertising",
  "Auto expense": "Schedule C - Car and truck expenses, needs method support",
  "Business meals": "Schedule C - Meals, staged at 50%",
  Equipment: "Asset / depreciation / Section 179 review",
  "Equipment / furniture": "Asset / depreciation / Section 179 review",
  "Home office": "Home office worksheet / CPA review",
  "Local transportation": "Schedule C - Travel / local transport",
  "Mixed supplies": "Schedule C - Supplies, allocated",
  "Office supplies": "Schedule C - Supplies",
  Personal: "Exclude from business expenses",
  "Phone and internet": "Schedule C - Utilities / phone, allocated",
  "Printing and postage": "Schedule C - Office / postage",
  "Software subscriptions": "Schedule C - Office / software",
  Travel: "Schedule C - Travel",
});

const CPA_REVIEW_CATEGORIES = new Set([
  "Auto expense",
  "Business meals",
  "Equipment",
  "Equipment / furniture",
  "Home office",
  "Phone and internet",
  "Travel",
]);

function normalizeIdPart(part) {
  return String(part ?? "none")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function createId(prefix, parts) {
  const normalizedPrefix = normalizeIdPart(prefix);
  const normalizedParts = parts.map(normalizeIdPart).filter(Boolean);
  return [normalizedPrefix, ...normalizedParts].filter(Boolean).join("_");
}

export function scheduleLineForCategory(category) {
  return SCHEDULE_LINE_BY_CATEGORY[category] ?? "CPA classify";
}

export function classifyReviewRisk({ taxCategory, businessUsePct, amount }) {
  const category = taxCategory ?? "";
  const pct = Number(businessUsePct);
  const value = Number(amount);
  const reasons = [];
  let owner = REVIEW_OWNER.SYSTEM;

  if (category === "Personal") {
    reasons.push(
      "Personal/non-deductible staging requires user confirmation when paid from a business account."
    );
    owner = REVIEW_OWNER.USER;
  } else {
    if (scheduleLineForCategory(category) === "CPA classify") {
      reasons.push("Unmapped category requires CPA classification.");
      owner = REVIEW_OWNER.CPA;
    }

    if (CPA_REVIEW_CATEGORIES.has(category)) {
      reasons.push(
        `${category} is a high-risk Schedule C staging area and requires CPA review.`
      );
      owner = REVIEW_OWNER.CPA;
    }

    if (pct > 0 && pct < 100) {
      reasons.push("Mixed-use allocation requires CPA review.");
      owner = REVIEW_OWNER.CPA;
    }

    // SYSTEM POLICY (not an IRS rule): flag large transactions for CPA review.
    // See references/policy-thresholds.md.
    if (Math.abs(value) >= 1000) {
      reasons.push(
        "Large transaction should be reviewed for support, capitalization, or classification."
      );
      owner = REVIEW_OWNER.CPA;
    }
  }

  if (value < 0) {
    reasons.push("Refund or credit should offset the original expense category.");
  }

  return {
    requiresReview: reasons.length > 0,
    owner,
    reason: reasons.join("; "),
  };
}
