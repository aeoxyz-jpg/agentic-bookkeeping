# Source Folder Contract

V1 uses folder mode.

Required structure:

```text
tax-project/
  profile/
  sources/
    bank/
    cards/
    income/
    tax_forms/
    receipts/
    mileage/
    home_office/
  work/
  output/
```

Only CSV and XLSX files in `sources/bank`, `sources/cards`, `sources/income`, and `sources/tax_forms` can contribute numeric amounts. PDF, image, and receipt files are indexed as evidence only in v1.

Raw exports are placed in `sources/<kind>/` as-is and are never overwritten. `adapt-sources.mjs` writes a `<name>.canonical.csv` sibling alongside each raw original and marks the raw file `numericEligible: false` in `work/source_inventory.json`; canonical CSVs are marked `numericEligible: true`. The downstream `import-structured` reads only eligible files. Cross-period rows (transaction date outside the tax year) and rows that cannot be parsed are recorded in `work/quarantine.jsonl` and are never imported into SQLite.

If a source account has no structured CSV/XLSX file, emit a structured-source blocker.
