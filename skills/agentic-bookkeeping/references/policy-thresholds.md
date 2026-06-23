# System Policy Thresholds (not IRS rules)

These numbers are this skill's own review/automation guardrails. They have **no
basis in IRS rules** and must not be presented to a user as tax law. They exist
only to route work to the right reviewer and to gate auto-acceptance.

| Threshold | Value | Where | Purpose |
|-----------|-------|-------|---------|
| Auto-accept default | $250 | `classification-tasks.mjs` | Below this, a high-confidence proposal may auto-accept. |
| Auto-accept ceiling | $1,000 | `classification-tasks.mjs` | The auto-accept threshold can never exceed this. |
| Large-transaction review | $1,000 | `bookkeeping-schema.mjs` | At/above this, route to CPA review for support/capitalization. |
| Confidence cutoff | 0.90 | `proposal-importer.mjs` | Minimum proposal confidence before non-review acceptance. |

Tax-law figures (meals 50%, Schedule C line numbers) live in `irs-grounding.md`
and the emitter, not here.
