<div align="center">

# 📒 Agentic Schedule C Bookkeeping

**Turn a year of messy bank, card, and income exports into a clean, validated, CPA-ready handoff package — without paying your accountant to do data entry, and without trusting an AI to invent tax numbers.**

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node ≥ 22](https://img.shields.io/badge/Node-%E2%89%A5%2022-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Tests](https://img.shields.io/badge/tests-384%20passing-brightgreen.svg)](#-requirements--commands)
[![No native deps](https://img.shields.io/badge/native%20deps-none-success.svg)](#-requirements--commands)
[![Scope: organizer + CPA handoff](https://img.shields.io/badge/scope-organizer%20%2B%20CPA%20handoff-orange.svg)](#-what-it-deliberately-does-not-do)

</div>

This is an **agent-operated skill** for Claude Code / Codex. You work alongside the agent; it drives a **deterministic script pipeline** that ingests your records, proposes transaction categories, validates everything **fail-closed**, and produces a spreadsheet + manifest + ZIP you can hand straight to a CPA.

> **The deal:** every number it emits traces back to one of *your* source files. The agent can categorize — it can never invent an amount, a date, or a tax computation.

---

## ✨ What you get

| | |
|---|---|
| 📥 **Ingest** | Structured exports (bank, credit card, income platforms, tax forms) become a normalized ledger; receipts/PDFs are inventoried as evidence. |
| 🏷️ **Classify** | Every transaction mapped to a Schedule C expense category — with the tricky ones (mixed-use, large, personal-on-business, high-risk) flagged for a human. |
| 🧮 **Reconcile** | Totals tied out so the numbers you hand over actually add up. |
| 📚 **Ground** | Tax-sensitive categories cite IRS source references. |
| 🔒 **Validate** | Fail-closed gates run against a read-only snapshot — a package ships *only* when no hard blocker remains. |
| 📦 **Hand off** | A polished XLSX + manifest + validation report + ZIP, ready for your CPA. |

The result: your CPA receives organized, tied-out, sourced books and spends their time on **judgment** — not on retyping your statements.

### 👤 Who it's for

US **sole proprietors / single-member LLCs** filing **Schedule C**. Three one-person businesses ship with built-in profiles:

| Profile | Typical categories it understands |
|---|---|
| 🏠 **Real estate agents** | MLS dues, lockbox, signage, staging, photography, brokerage/referral fees, mileage |
| 🛡️ **Insurance agents** | Carrier commissions, chargebacks, E&O, licensing, CE, lead-gen, CRM |
| 💼 **Consultants / freelancers** | Retainers, project fees, software, subcontractors, travel, meals, equipment |

---

## 🚫 What it deliberately does NOT do

This is a **transaction organizer + CPA handoff**, by design — **not** tax-prep software and **not** a substitute for a professional. It does **not**:

- ❌ File returns or give final tax, legal, or accounting advice.
- ❌ Compute **depreciation / §179**, the **mileage deduction**, the **home-office deduction**, or **Form 1099-NEC** amounts — those require tax-law judgment and are left to your CPA.
- ❌ Present its Schedule C figures as final deductions — they are **preliminary category subtotals for review**.

This boundary *is* the trust model: with no fabricated tax computations, there are none to get wrong. It is declared in machine-readable form (`skills/agentic-bookkeeping/scripts/lib/product-scope.mjs`), printed on the package cover sheet, and spoken in the disclaimer.

---

## ⚙️ How it works

The agent runs these deterministic scripts in order, each scoped to one tax-project folder (`--project <folder>`). The agent's **only** way to influence output is writing the two `*.jsonl` files marked `✍️` — it can never touch source amounts, dates, accounts, or the final ledger.

```
1  init-project                      scaffold the tax-project folder
2  scan-sources                      hash + inventory every file (content-addressed)
3  generate-adaptation-tasks  ─┐
        ✍️  agent writes  work/source_mappings.jsonl   (how to read each dirty export)
4  adapt-sources              ─┘     normalize headers / dates / amount signs
5  import-structured                 CSV/XLSX → SQLite ledger   (numbers only)
6  generate-classification-tasks ─┐
        ✍️  agent writes  work/classification_proposals.jsonl   (proposed categories)
7  import-classification-proposals ─┘  apply categories, flag the tricky ones
8  validate-package                  fail-closed gates on a READ-ONLY snapshot
9  export-package                    →  output/   XLSX + manifest + report + ZIP
```

**Invariants that keep it honest:**

- 🔢 Numeric facts are read **only** from structured CSV/XLSX. PDFs/receipts are indexed as evidence, never as numeric sources.
- 🗄️ **SQLite is the system of record.** The workbook/ZIP are regenerable projections of it.
- 🔐 Source files are **content-addressed by hash and never overwritten**.
- 🛑 `export-package` re-validates against a read-only snapshot and writes nothing while a hard blocker remains.

---

## 📋 Examples

A real-estate agent's $1,284.50 staging charge, end to end:

**1. Messy input** — a row in `sources/cards/amex.csv`:

```csv
Date,Description,Amount
03/14/2025,"STAGING DEPOT #221   SACRAMENTO CA",-1284.50
```

**2. After `import-structured`** — a normalized ledger row (in SQLite, the system of record):

| tx_id | date | payee | amount | account | direction |
|---|---|---|---|---|---|
| `tx_a1b2c3…` | 2025-03-14 | Staging Depot | 1284.50 | Amex | outflow |

**3. The agent reads a task** — one line of `work/classification_tasks.jsonl`:

```json
{"batch_id":"batch_…","tax_year":2025,"industry_profile":"real_estate","taxonomy_version":"schedule-c-v1",
 "transactions":[{"tx_id":"tx_a1b2c3…","date":"2025-03-14","merchant":"Staging Depot","amount":1284.50,"account":"Amex","memo":"","direction":"outflow"}],
 "allowed_categories":["Advertising","Supplies","Commissions and fees","Travel","…"],
 "control":{"auto_accept_threshold":250,"confidence_threshold":0.9}}
```

**4. The agent writes a proposal** — its only lever, one line of `work/classification_proposals.jsonl`:

```json
{"batch_id":"batch_…","task_digest":"…","model_context":{"prompt_version":"v1","taxonomy_version":"schedule-c-v1"},
 "proposals":[{"tx_id":"tx_a1b2c3…","proposed_category":"Advertising","proposed_business_use_pct":100,
   "confidence":0.94,"grounding_id":"irs_2025_schedule_c_instructions",
   "reason":"Property staging is listing-marketing spend.","needs_user_question":false,"question":null}]}
```

A genuinely ambiguous charge instead becomes a **review flag** the human must resolve:

```json
{"tx_id":"tx_d4e5f6…","proposed_category":"Phone and internet","proposed_business_use_pct":60,
 "confidence":0.55,"grounding_id":"irs_2025_pub_334",
 "reason":"Cell bill; likely mixed personal/business.",
 "needs_user_question":true,"question":"What percent of this phone plan is business use?"}
```

**5. `export-package` result** — emitted only after every gate passes:

```json
{"status":"exported","validation_status":"passed","package_status":"CPA-ready","tax_year":2025,
 "artifacts":["cpa_bookkeeping_package_2025.xlsx","package_manifest.json",
              "validation_report.json","validation_report.md","cpa_bookkeeping_package_2025.zip"]}
```

The XLSX lands with tabs for Cover, Source Inventory, Income Summary, Normalized Transactions, Expense Category Summary, Review Flags, IRS Grounding Log, Validation Summary, and Audit Trail.

---

## 🚀 Quick start

Requires **Node ≥ 22** (uses the built-in `node:sqlite` `DatabaseSync`). XLSX I/O is pure-JS via `exceljs` — no native build step.

```bash
npm install
npm test                                              # ~384 tests
node skills/agentic-bookkeeping/scripts/run-demo.mjs --project /tmp/bk-demo
```

`run-demo.mjs` runs the full pipeline end to end against a throwaway folder and writes a sample package to `output/`.

> ⚠️ It is an installation smoke test — never run it against real tax data.

### Installing the skill

The skill lives under `skills/agentic-bookkeeping/`. Two manifests share one core (`scripts/`, `references/`, `assets/` are single-sourced):

- `SKILL.md` — Codex wording.
- `SKILL.claude.md` — Claude wording; deploy this as `SKILL.md` for a Claude Code install.

---

## 📊 Requirements & commands

| | |
|---|---|
| **Runtime** | Node ≥ 22 (built-in `node:sqlite`); `exceljs` for XLSX (pure JS, no native deps) |
| **Full suite** | `npm test` — ~384 tests |
| **Smoke test** | `node skills/agentic-bookkeeping/scripts/run-demo.mjs --project <folder>` |

---

## 🧭 Status & scope

Current implementation is the **foundation slice** of the full design: folder-mode ingestion, agent classification round-trip, fail-closed validation, and CPA package export. PDFs/receipts are evidence-only in v1.

Package status is **CPA-ready** (zero open warnings) or **User-reviewed** (open review items remain). With hard blockers, only the source inventory and validation reports are produced — never a package that passed a blocker.

> **Not tax advice.** Final tax treatment must be reviewed by you and a qualified professional.

---

<div align="center">
<sub>Licensed under <a href="LICENSE">Apache-2.0</a> · © 2026 Nikko &amp; Co LLC</sub>
</div>
