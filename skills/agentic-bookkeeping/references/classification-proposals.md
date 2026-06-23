# Classification Proposals

Codex writes `work/classification_proposals.jsonl`; scripts validate and import it.

Each line is one batch result:

```json
{"batch_id":"batch_2025_card_google_ads_2025_03","model_context":{"prompt_version":"classification-v1","taxonomy_version":"schedule-c-v1"},"proposals":[{"tx_id":"tx_2025_card_2025_03_28_google_ads","proposed_category":"Advertising","proposed_business_use_pct":100,"confidence":0.93,"grounding_id":"irs_2025_pub_334","reason":"Paid ad platform for lead generation.","needs_user_question":false,"question":""}]}
```

Codex must not include or modify source amount, source date, source account, source row, or source hash.

Auto-accept only if confidence is at least 0.90, category and grounding are valid, business use is 100%, the amount is under the configured threshold, and no high-risk trigger applies.
