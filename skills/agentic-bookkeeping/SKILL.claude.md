---
name: agentic-bookkeeping
description: IRS-grounded Schedule C small-business bookkeeping workflow for US sole proprietors and single-member LLCs. Use when Claude is asked to organize small business tax records, bookkeeping, bank or credit-card transaction classification, CPA handoff packages, Schedule C support, tax-season cleanup, or records for real estate agents, insurance agents, consultants, freelancers, one-person companies, and family-run small businesses. This skill uses folder-mode source ingestion, Claude-operated classification proposals, deterministic validation scripts, SQLite audit state, IRS grounding, and fail-closed package generation; it is not for final tax filing or final tax/legal advice.
---

# Agentic Bookkeeping (Claude)

Use this skill to guide a US Schedule C bookkeeping workflow and generate a CPA handoff package from a tax project folder.

> **Shared core:** The `scripts/`, `references/`, and `assets/` in this directory are single-sourced and identical to the Codex skill (`SKILL.md`). Only this manifest's wording differs. For a Claude Code installation, deploy this file as the skill's `SKILL.md`.

## Start Every Run

1. Introduce the skill and its boundaries.
2. State the disclaimer from `references/disclaimer.md`.
3. Confirm the user is working on a US Schedule C / sole proprietor / single-member LLC workflow.
4. Ask for or create a tax project folder.
5. Run `scripts/init-project.mjs` before source ingestion.

## Core Boundary

- Claude may classify transactions only by writing `classification_proposals.jsonl`.
- Claude must not edit source facts, source amounts, source dates, source accounts, or final ledger tables directly.
- Scripts must read numeric facts only from structured CSV/XLSX sources.
- PDFs and receipts are evidence inventory in v1, not numeric ledger sources.
- If validation has hard blockers, do not generate the CPA-ready workbook or ZIP handoff package.
- For a tasked outflow row whose source category is blank (staged as `Other / CPA classify`), judge from vendor and memo whether it is personal spend charged to a business account. If so, propose category `Personal (non-deductible)`, business-use 0%, cite grounding `irs_recordkeeping_page`, and let it route to review. For rows that already carry a source category, confirm that same category. Always cite the grounding whose rule area matches the category — `irs_2025_schedule_c_instructions` for Schedule C expense lines, `irs_recordkeeping_page` for personal or recordkeeping items.

## Workflow

1. Read `references/source-folder-contract.md` when creating or checking a project folder.
2. Read `references/workflow.md` before running the end-to-end workflow.
3. Read `references/classification-proposals.md` before producing classification JSONL.
4. Read `references/validation-gates.md` before explaining blockers or package status.
5. Use `references/irs-grounding.md`, `references/taxonomy.md`, and `references/industry-profiles.md` as needed for classification and review questions.

## Script Order

Run scripts from this skill folder unless a script argument explicitly points to a tax project:

```bash
node scripts/init-project.mjs --project <tax-project> --tax-year <year>
node scripts/scan-sources.mjs --project <tax-project>
node scripts/generate-adaptation-tasks.mjs --project <tax-project>
```

Then Claude writes:

```text
<tax-project>/work/source_mappings.jsonl
```

See `references/source-mappings.md` for the mapping schema. Claude maps structure only (column names, direction rule, account label) and never writes transaction values.

Continue:

```bash
node scripts/adapt-sources.mjs --project <tax-project> --tax-year <year>
node scripts/import-structured.mjs --project <tax-project>
node scripts/generate-classification-tasks.mjs --project <tax-project>
```

Then Claude writes classifications. Outflows (expenses) go in one file; inflows (income) in a separate
sibling file. `generate-classification-tasks.mjs` emits both task files (`classification_tasks.jsonl` and
`income_classification_tasks.jsonl`); write a proposal file for each:

```text
<tax-project>/work/classification_proposals.jsonl         # expense classifications (outflows)
<tax-project>/work/income_classification_proposals.jsonl  # income classifications (inflows) — optional
```

The income file is optional: omit it when the project has no inflows to classify. Income proposals carry
only the income category; inclusion in business income (vs transfer/interest/owner-contribution/refund)
is derived deterministically — never proposed.

Note: `normalize-sources.mjs` is deprecated in favor of `adapt-sources.mjs`.

Continue:

```bash
node scripts/import-classification-proposals.mjs --project <tax-project>
node scripts/validate-package.mjs --project <tax-project>
node scripts/export-package.mjs --project <tax-project>
```

`export-package.mjs` fails closed: it re-validates against a read-only SQLite snapshot and only writes the CPA workbook, `package_manifest.json`, and ZIP bundle to `<tax-project>/output/` when no hard blockers remain.

## Demo

Use `node scripts/run-demo.mjs --project <temp-demo-folder>` only for installation validation. Do not mix demo files with user tax projects.
