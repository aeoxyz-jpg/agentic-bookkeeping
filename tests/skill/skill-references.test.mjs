import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const files = [
  "workflow.md",
  "disclaimer.md",
  "irs-grounding.md",
  "taxonomy.md",
  "industry-profiles.md",
  "validation-gates.md",
  "classification-proposals.md",
  "source-folder-contract.md",
];

test("skill references cover the required workflow topics", async () => {
  const bodies = new Map();
  for (const file of files) {
    const body = await readFile(`skills/agentic-bookkeeping/references/${file}`, "utf8");
    bodies.set(file, body);
    assert.equal(body.length > 50, true, `${file} should not be empty`);
  }

  const disclaimer = bodies.get("disclaimer.md");
  assert.match(disclaimer, /not a CPA, enrolled agent, attorney, financial advisor, or tax preparer/);
  assert.match(disclaimer, /does not provide final tax, legal, investment, or accounting advice/);
  assert.match(disclaimer, /qualified professional/);

  const sourceContract = bodies.get("source-folder-contract.md");
  for (const folder of ["sources/bank", "sources/cards", "sources/income", "sources/tax_forms"]) {
    assert.match(sourceContract, new RegExp(folder));
  }
  assert.match(sourceContract, /Only CSV and XLSX files/);
  assert.match(sourceContract, /can contribute numeric amounts/);
  assert.match(sourceContract, /PDF, image, and receipt files are indexed as evidence only in v1/);
  assert.match(sourceContract, /structured-source blocker/);

  const taxonomy = bodies.get("taxonomy.md");
  const highRiskLine = taxonomy.match(/^High-risk categories always require review: .+$/m)?.[0] ?? "";
  assert.match(highRiskLine, /High-risk categories always require review/);
  for (const category of [
    "Meals",
    "Travel",
    "Car and truck",
    "Home office worksheet",
    "Assets/equipment review",
    "Contract labor",
    "Commissions and fees",
    "mixed-use expenses",
    "Personal/non-deductible",
    "Other / CPA classify",
  ]) {
    assert.match(highRiskLine, new RegExp(category));
  }

  const grounding = bodies.get("irs-grounding.md");
  for (const groundingId of [
    "irs_2025_schedule_c_instructions",
    "irs_2025_pub_334",
    "irs_2025_pub_463",
    "irs_pub_583_records",
    "irs_2025_pub_587",
    "irs_recordkeeping_page",
    "irs_self_employed_tax_center",
  ]) {
    assert.match(grounding, new RegExp(groundingId));
  }
  assert.match(grounding, /freshness_status = unchecked/);
  assert.match(grounding, /stale or missing source affects a tax-sensitive auto-accept rule, route to review/);

  const validation = bodies.get("validation-gates.md");
  assert.match(validation, /Fail closed on hard blockers/);
  assert.match(validation, /Source row totals do not match SQLite imports/);
  assert.match(validation, /generate source inventory and validation reports only/);

  const proposals = bodies.get("classification-proposals.md");
  assert.match(proposals, /classification_proposals\.jsonl/);
  const sourceFactProhibition =
    proposals.match(/^Codex must not include or modify .+$/m)?.[0] ?? "";
  assert.match(sourceFactProhibition, /must not include or modify/);
  for (const sourceFact of [
    "source amount",
    "source date",
    "source account",
    "source row",
    "source hash",
  ]) {
    assert.match(sourceFactProhibition, new RegExp(sourceFact));
  }
  assert.match(proposals, /confidence is at least 0\.90/);
  assert.match(proposals, /category and grounding are valid/);
  assert.match(proposals, /business use is 100%/);
  assert.match(proposals, /amount is under the configured threshold/);
  assert.match(proposals, /no high-risk trigger applies/);
});
