# Source Mappings

The agent writes `work/source_mappings.jsonl` after reviewing the adaptation tasks emitted by `generate-adaptation-tasks.mjs`. Scripts validate and apply it.

Each line is one JSON object — one per source file:

```json
{"source":"sources/bank/chase_business_checking_2025.csv","accountLabel":"business_checking","directionRule":"sign","columnMap":{"date":"Transaction Date","post_date":"Post Date","amount":"Amount","payee":"Description","memo":"Memo"}}
```

```json
{"source":"sources/cards/amex_business_2025.csv","accountLabel":"amex_business","directionRule":{"dual_columns":{"debitCol":"Charge","creditCol":"Credit"}},"columnMap":{"date":"Date","amount":null,"payee":"Description","category":"Category"}}
```

## Schema

`source` (string) — the source path from the inventory, e.g. `sources/bank/chase_business_checking_2025.csv`. Must match an entry in `work/source_inventory.json`.

`accountLabel` (string, required, non-empty) — the account name injected as the canonical `account` column. Raw exports do not carry an account label; this field supplies it. Example: `business_checking`, `amex_business`, `paypal_income`.

`directionRule` (required) — one of:

- `"sign"` — negative amount → outflow, positive → inflow; zero treated as inflow.
- `"all_inflow"` — every row is an inflow regardless of sign.
- `"all_outflow"` — every row is an outflow regardless of sign.
- `{ "dual_columns": { "debitCol": "<header>", "creditCol": "<header>" } }` — exactly one of the two named columns is non-empty per row. The non-empty column determines direction: `debitCol` → outflow, `creditCol` → inflow. Rows where both columns are empty or both are filled are quarantined as `parse_error` (with the reason in the record's `detail` field).

When `dual_columns` is used, `columnMap.amount` must be `null`; `adapt-sources` derives the amount from whichever column is populated.

`columnMap` (object) — maps canonical field names to raw header names in the source file, or `null` if absent. Keys:

| Key | Required | Notes |
|---|---|---|
| `date` | required | Transaction date; must parse to a valid date. |
| `post_date` | optional | Posting/settlement date; carried through if present. |
| `amount` | required unless `dual_columns` | Raw amount column. Must be `null` when `dual_columns` is used. |
| `payee` | recommended | Vendor or counterparty description. |
| `category` | optional | Source-provided category label. |
| `memo` | optional | Additional free-text field. |
| `external_txn_id` | optional | Bank-assigned transaction ID for dedup. |

## Boundary rule

The agent maps **structure only** — column names, direction logic, account label — and never writes transaction values. `adapt-sources` reads all numeric and string values directly from the raw source bytes and verifies a row-count and amount tie-out before writing any output. This boundary is enforced the same way as the classification boundary: scripts own facts, the agent owns structure and judgment.

## What adapt-sources does with the mappings

`adapt-sources.mjs --project <p> --tax-year <y>` applies each mapping deterministically:

- Cleans amounts (strips currency symbols, commas, parenthetical negatives).
- Parses dates to ISO 8601.
- Derives `direction` (`inflow` / `outflow`) per the `directionRule`.
- Injects `account` from `accountLabel`.
- Folds a non-empty mapped `category` value into `memo` as `cat:<value>`; the canonical `category` column is always emitted empty in v1 (classification assigns it later).
- Verifies row-count and net-amount tie-out against the raw source; fails closed if the tie-out does not match.
- Quarantines anomalous rows to `work/quarantine.jsonl` rather than silently dropping them.
- Writes `sources/<kind>/<name>.canonical.csv` alongside the raw original.
- Rewrites `work/source_inventory.json`: raw originals are marked `numericEligible: false`; canonical CSVs are marked `numericEligible: true`.

## Quarantine behavior

Rows are written to `work/quarantine.jsonl` (never imported) when:

- `cross_period` — the transaction date falls outside the tax year specified in `--tax-year`.
- `parse_error` — any other row-level failure (unparseable date, unparseable amount, or an ambiguous dual-column row where both or neither of `debitCol`/`creditCol` are filled); the failing message is recorded in the quarantine record's `detail` field.

Empty-payee rows are not quarantined; they import with `payee` set to `(missing vendor)` and are flagged for review in the classification task batch.

The agent must not alter `work/quarantine.jsonl`; it is written by `adapt-sources` and read by downstream validation gates.
