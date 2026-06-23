# Validation Gates

Fail closed on hard blockers:

- Missing structured source for an account expected to affect totals.
- Source row totals do not match SQLite imports.
- Account/month totals do not tie out.
- Category totals do not match ledger detail.
- Income gross/refunds/fees/net deposits do not tie separately.
- Invalid or stale grounding for accepted tax-sensitive classifications.
- Invalid proposal JSONL.
- Workbook formula errors.

When hard blockers exist, generate source inventory and validation reports only.
