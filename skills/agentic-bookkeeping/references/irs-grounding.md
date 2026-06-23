# IRS Grounding Pack

Bundled v1 sources:

- `irs_2025_schedule_c_instructions`: https://www.irs.gov/pub/irs-pdf/i1040sc.pdf
- `irs_2025_pub_334`: https://www.irs.gov/pub/irs-pdf/p334.pdf
- `irs_2025_pub_463`: https://www.irs.gov/pub/irs-pdf/p463.pdf
- `irs_pub_583_records`: https://www.irs.gov/pub/irs-pdf/p583.pdf
- `irs_2025_pub_587`: https://www.irs.gov/pub/irs-pdf/p587.pdf
- `irs_recordkeeping_page`: https://www.irs.gov/businesses/small-businesses-self-employed/recordkeeping
- `irs_self_employed_tax_center`: https://www.irs.gov/businesses/small-businesses-self-employed/self-employed-individuals-tax-center

If freshness cannot be checked, record `freshness_status = unchecked`. If a stale or missing source affects a tax-sensitive auto-accept rule, route to review.

**Freshness is a MANUAL point-in-time check — there is no automated/network re-verification in this codebase.** `freshness_status = "checked"` with a `last_checked_at` date means a human confirmed, on that date, that the cited IRS URL resolves and is the correct, current document for the tax year. It does **not** prove the document is still current later. Re-verify (and downgrade to `unchecked` if you cannot) when: today is well past `last_checked_at`, or the cited form/pub revision year has advanced beyond the tax year being prepared. The shipped rules were last manually verified on **2026-06-21** (Schedule C instructions and the recordkeeping page were content-confirmed against irs.gov; the remaining entries use the standard irs.gov form/pub URL paths and were not deep-content-verified that day). The export gate that requires fresh grounding is therefore only as strong as this manual check — treat it as a disclosed limitation, not a guarantee.
