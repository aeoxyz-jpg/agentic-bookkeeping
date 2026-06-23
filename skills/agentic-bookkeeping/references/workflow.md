# Workflow

1. Introduce the skill and disclaimer.
2. Collect the medium-depth business profile.
3. Initialize the tax project folder.
4. Scan and hash sources.
5. Generate adaptation tasks (`generate-adaptation-tasks.mjs`): emits `work/adaptation_tasks.jsonl` with headers, sample rows, canonical schema, and allowed direction rules for each source.
6. Have the agent write `work/source_mappings.jsonl`: one JSON object per source mapping structure only (column names, direction rule, account label) — never transaction values. See `references/source-mappings.md`.
7. Adapt sources (`adapt-sources.mjs`): apply mappings deterministically, clean amounts and dates, derive direction, verify row-count and amount tie-out (fail-closed), quarantine anomalies to `work/quarantine.jsonl`, write canonical CSVs, and rewrite the inventory.
8. Import structured CSV/XLSX numbers into SQLite.
9. Generate classification task batches.
10. Have Codex write classification proposals JSONL.
11. Import and validate proposals.
12. Run validation gates.
13. Export CPA handoff artifacts only when no hard blockers remain.
