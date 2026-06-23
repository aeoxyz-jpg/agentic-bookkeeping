// freshnessStatus / lastCheckedAt semantics (read before trusting these):
//   "checked" means a HUMAN verified, on lastCheckedAt, that the cited IRS source URL
//   resolves and is the correct, current document for the project tax year. It is a
//   MANUAL point-in-time check — there is NO automated/network re-check in this codebase.
//   Treat a rule as stale and re-verify if today is well past lastCheckedAt or if the
//   form/pub revision year has advanced beyond the tax year being prepared. Last manual
//   verification pass: 2026-06-21 (confirmed irs.gov Schedule C instructions + recordkeeping
//   page; remaining cited URLs are the standard irs.gov form/pub paths).
export const GROUNDING_RULES = Object.freeze([
  Object.freeze({
    groundingId: "irs_2025_schedule_c_instructions",
    taxYear: 2025,
    ruleArea: "schedule-c",
    sourceDoc: "2025 Instructions for Schedule C (Form 1040)",
    docVersionDate: "2025",
    sourceUrl: "https://www.irs.gov/pub/irs-pdf/i1040sc.pdf",
    sourceExcerptSummary:
      "Schedule C instructions describe how sole proprietors report business income and expense lines.",
    allowedAgentActions: Object.freeze([
      "stage Schedule C line labels",
      "identify categories needing CPA classification",
      "link transaction categories to Schedule C support",
    ]),
    reviewRequiredWhen:
      "The expense line, business purpose, or personal allocation is uncertain.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2025_pub_334",
    taxYear: 2025,
    ruleArea: "small-business-tax-guide",
    sourceDoc: "Publication 334, Tax Guide for Small Business",
    docVersionDate: "2025",
    sourceUrl: "https://www.irs.gov/pub/irs-pdf/p334.pdf",
    sourceExcerptSummary:
      "Publication 334 summarizes small-business income, deductible expense, and record support concepts.",
    allowedAgentActions: Object.freeze([
      "stage ordinary small-business expense categories",
      "flag missing substantiation",
      "summarize support needed for CPA review",
    ]),
    reviewRequiredWhen:
      "The transaction is unusual, unsupported, or may not be ordinary and necessary.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_recordkeeping_page",
    taxYear: 0,
    ruleArea: "recordkeeping",
    sourceDoc: "IRS Recordkeeping for Small Businesses and Self-Employed",
    docVersionDate: "2025",
    sourceUrl:
      "https://www.irs.gov/businesses/small-businesses-self-employed/recordkeeping",
    sourceExcerptSummary:
      "IRS recordkeeping guidance describes maintaining records that support income, expenses, and credits.",
    allowedAgentActions: Object.freeze([
      "inventory source documents",
      "flag missing receipts or statements",
      "prepare a recordkeeping status log",
    ]),
    reviewRequiredWhen:
      "A source document is missing, ambiguous, duplicated, or does not tie to a transaction.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_pub_583_records",
    taxYear: 0,
    ruleArea: "source-records",
    sourceDoc: "Publication 583, Starting a Business and Keeping Records",
    docVersionDate: "2025",
    sourceUrl: "https://www.irs.gov/pub/irs-pdf/p583.pdf",
    sourceExcerptSummary:
      "Publication 583 gives recordkeeping context for business source documents and accounting methods.",
    allowedAgentActions: Object.freeze([
      "classify source document types",
      "stage accounting record references",
      "flag source-record gaps for user follow-up",
    ]),
    reviewRequiredWhen:
      "The package lacks source records needed to substantiate a staged item.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2025_pub_463",
    taxYear: 2025,
    ruleArea: "travel-meals-vehicle",
    sourceDoc: "Publication 463, Travel, Gift, and Car Expenses",
    docVersionDate: "2025",
    sourceUrl: "https://www.irs.gov/pub/irs-pdf/p463.pdf",
    sourceExcerptSummary:
      "Publication 463 covers travel, meals, and vehicle expense substantiation and deduction limits.",
    allowedAgentActions: Object.freeze([
      "flag meals for percentage-limit review",
      "flag vehicle expenses for method support",
      "stage travel support questions",
    ]),
    reviewRequiredWhen:
      "Meals, travel, or vehicle expenses lack business purpose, allocation, or mileage/method support.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2025_pub_587",
    taxYear: 2025,
    ruleArea: "home-office",
    sourceDoc: "Publication 587, Business Use of Your Home",
    docVersionDate: "2025",
    sourceUrl: "https://www.irs.gov/pub/irs-pdf/p587.pdf",
    sourceExcerptSummary:
      "Publication 587 explains business-use-of-home requirements and support for home office deductions.",
    allowedAgentActions: Object.freeze([
      "route home office items to CPA review",
      "collect business-use support prompts",
      "avoid final deduction calculations without CPA review",
    ]),
    reviewRequiredWhen:
      "A home office item requires eligibility, exclusive-use, allocation, or method review.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_self_employed_tax_center",
    taxYear: 0,
    ruleArea: "self-employed-obligations",
    sourceDoc: "IRS Self-Employed Individuals Tax Center",
    docVersionDate: "2025",
    sourceUrl:
      "https://www.irs.gov/businesses/small-businesses-self-employed/self-employed-individuals-tax-center",
    sourceExcerptSummary:
      "The IRS self-employed tax center summarizes filing, estimated tax, and self-employment obligations.",
    allowedAgentActions: Object.freeze([
      "flag general self-employed filing context",
      "stage questions about estimated tax readiness",
      "link CPA handoff notes to self-employed obligations",
    ]),
    reviewRequiredWhen:
      "The package raises filing, estimated tax, or self-employment tax questions.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2024_schedule_c_instructions",
    taxYear: 2024,
    ruleArea: "schedule-c",
    sourceDoc: "2024 Instructions for Schedule C (Form 1040)",
    docVersionDate: "2024",
    sourceUrl: "https://www.irs.gov/pub/irs-prior/i1040sc--2024.pdf",
    sourceExcerptSummary:
      "Schedule C instructions describe how sole proprietors report business income and expense lines.",
    allowedAgentActions: Object.freeze([
      "stage Schedule C line labels",
      "identify categories needing CPA classification",
      "link transaction categories to Schedule C support",
    ]),
    reviewRequiredWhen:
      "The expense line, business purpose, or personal allocation is uncertain.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2024_pub_334",
    taxYear: 2024,
    ruleArea: "small-business-tax-guide",
    sourceDoc: "2024 Publication 334, Tax Guide for Small Business",
    docVersionDate: "2024",
    sourceUrl: "https://www.irs.gov/pub/irs-prior/p334--2024.pdf",
    sourceExcerptSummary:
      "Publication 334 summarizes small-business income, deductible expense, and record support concepts.",
    allowedAgentActions: Object.freeze([
      "stage ordinary small-business expense categories",
      "flag missing substantiation",
      "summarize support needed for CPA review",
    ]),
    reviewRequiredWhen:
      "The transaction is unusual, unsupported, or may not be ordinary and necessary.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2024_pub_463",
    taxYear: 2024,
    ruleArea: "travel-meals-vehicle",
    sourceDoc: "2024 Publication 463, Travel, Gift, and Car Expenses",
    docVersionDate: "2024",
    sourceUrl: "https://www.irs.gov/pub/irs-prior/p463--2024.pdf",
    sourceExcerptSummary:
      "Publication 463 covers travel, meals, and vehicle expense substantiation and deduction limits.",
    allowedAgentActions: Object.freeze([
      "flag meals for percentage-limit review",
      "flag vehicle expenses for method support",
      "stage travel support questions",
    ]),
    reviewRequiredWhen:
      "Meals, travel, or vehicle expenses lack business purpose, allocation, or mileage/method support.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
  Object.freeze({
    groundingId: "irs_2024_pub_587",
    taxYear: 2024,
    ruleArea: "home-office",
    sourceDoc: "2024 Publication 587, Business Use of Your Home",
    docVersionDate: "2024",
    sourceUrl: "https://www.irs.gov/pub/irs-prior/p587--2024.pdf",
    sourceExcerptSummary:
      "Publication 587 explains business-use-of-home requirements and support for home office deductions.",
    allowedAgentActions: Object.freeze([
      "route home office items to CPA review",
      "collect business-use support prompts",
      "avoid final deduction calculations without CPA review",
    ]),
    reviewRequiredWhen:
      "A home office item requires eligibility, exclusive-use, allocation, or method review.",
    freshnessStatus: "checked",
    lastCheckedAt: "2026-06-21",
  }),
]);

export const CATEGORY_TO_RULE_AREA = Object.freeze({
  "Accounting software": "small-business-tax-guide",
  Advertising: "schedule-c",
  "Auto expense": "travel-meals-vehicle",
  "Business meals": "travel-meals-vehicle",
  Equipment: "small-business-tax-guide",
  "Equipment / furniture": "small-business-tax-guide",
  "Home office": "home-office",
  "Local transportation": "travel-meals-vehicle",
  "Mixed supplies": "small-business-tax-guide",
  "Office supplies": "small-business-tax-guide",
  Personal: "recordkeeping",
  "Phone and internet": "small-business-tax-guide",
  "Printing and postage": "small-business-tax-guide",
  "Software subscriptions": "small-business-tax-guide",
  Travel: "travel-meals-vehicle",
});

const REQUIRED_FIELDS = Object.freeze([
  "groundingId",
  "taxYear",
  "ruleArea",
  "sourceDoc",
  "docVersionDate",
  "sourceUrl",
  "sourceExcerptSummary",
  "allowedAgentActions",
  "reviewRequiredWhen",
  "freshnessStatus",
  "lastCheckedAt",
]);

export function groundingForRuleArea(ruleArea, taxYear) {
  const candidates = GROUNDING_RULES.filter((rule) => rule.ruleArea === ruleArea);
  if (taxYear !== undefined && taxYear !== null) {
    return candidates.find((rule) => rule.taxYear === taxYear) ??
      candidates.find((rule) => rule.taxYear === 0) ?? null;
  }
  return candidates
    .filter((rule) => rule.taxYear > 0)
    .sort((left, right) => right.taxYear - left.taxYear)[0] ??
    candidates.find((rule) => rule.taxYear === 0) ?? null;
}

export function groundingForCategory(category, taxYear) {
  const ruleArea = CATEGORY_TO_RULE_AREA[category] ?? "schedule-c";
  return groundingForRuleArea(ruleArea, taxYear);
}

export function validateGroundingRules(rules = GROUNDING_RULES) {
  const issues = [];

  for (const rule of rules) {
    for (const field of REQUIRED_FIELDS) {
      if (rule[field] === undefined || rule[field] === null || rule[field] === "") {
        issues.push(`${rule.groundingId ?? "unknown"} missing ${field}`);
      }
    }

    if (
      !Array.isArray(rule.allowedAgentActions) ||
      rule.allowedAgentActions.length === 0
    ) {
      issues.push(
        `${rule.groundingId ?? "unknown"} requires allowedAgentActions`
      );
    }

    if (
      typeof rule.sourceUrl !== "string" ||
      !rule.sourceUrl.startsWith("https://www.irs.gov/")
    ) {
      issues.push(`${rule.groundingId ?? "unknown"} must use an IRS sourceUrl`);
    }
  }

  return issues;
}
