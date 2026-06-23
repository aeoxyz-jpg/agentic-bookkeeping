import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { GROUNDING_RULES, validateGroundingRules } from "../../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";

const skillRoot = "skills/agentic-bookkeeping";
const FRESH_STATUSES = new Set(["checked", "current", "fresh"]);

test("every script the SKILL.md workflow references exists on disk", async () => {
  const skill = await readFile(`${skillRoot}/SKILL.md`, "utf8");
  const referenced = [...new Set([...skill.matchAll(/scripts\/([a-z0-9-]+\.mjs)/g)].map((match) => match[1]))];
  assert.ok(referenced.length >= 8, `SKILL.md should document the pipeline scripts, found ${referenced.length}`);
  for (const script of referenced) {
    const entry = await stat(join(skillRoot, "scripts", script));
    assert.equal(entry.isFile(), true, `referenced script missing: ${script}`);
  }
});

test("the documented pipeline names every stage in order", async () => {
  const skill = await readFile(`${skillRoot}/SKILL.md`, "utf8");
  const ordered = [
    "init-project.mjs",
    "scan-sources.mjs",
    "import-structured.mjs",
    "generate-classification-tasks.mjs",
    "import-classification-proposals.mjs",
    "validate-package.mjs",
    "export-package.mjs",
  ];
  let cursor = 0;
  for (const script of ordered) {
    const found = skill.indexOf(script, cursor);
    assert.notEqual(found, -1, `SKILL.md must reference ${script} in pipeline order`);
    cursor = found;
  }
});

test("Claude manifest shares the script core and matches the Codex pipeline", async () => {
  const codex = await readFile(`${skillRoot}/SKILL.md`, "utf8");
  const claude = await readFile(`${skillRoot}/SKILL.claude.md`, "utf8");

  assert.match(claude, /^---\nname: agentic-bookkeeping/m);
  assert.match(claude, /Schedule C/);
  assert.match(claude, /classification_proposals\.jsonl/);
  // The Claude manifest must speak as Claude, not Codex, in the operator role.
  assert.match(claude, /Claude may classify transactions only by writing/);
  assert.match(claude, /Claude writes/);
  assert.doesNotMatch(claude, /Codex may classify|Codex writes/);

  // Both manifests must drive the exact same pipeline scripts.
  const scriptsOf = (body) => new Set([...body.matchAll(/scripts\/([a-z0-9-]+\.mjs)/g)].map((m) => m[1]));
  assert.deepEqual([...scriptsOf(claude)].sort(), [...scriptsOf(codex)].sort());
});

test("IRS grounding rules record an honest, non-future manual-check date", () => {
  // This validates the RECORDED freshness metadata (a manual point-in-time check; see the
  // header comment in irs-grounding.mjs). It is NOT a live fetch — CI cannot reach irs.gov —
  // so it cannot prove the cited documents are still current, only that the metadata is
  // well-formed and not back/forward-dated implausibly.
  assert.deepEqual(validateGroundingRules(), []);
  assert.ok(GROUNDING_RULES.length >= 7);
  const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  for (const rule of GROUNDING_RULES) {
    assert.ok(FRESH_STATUSES.has(rule.freshnessStatus), `${rule.groundingId} freshnessStatus ${rule.freshnessStatus}`);
    assert.match(rule.lastCheckedAt, /^\d{4}-\d{2}-\d{2}$/, `${rule.groundingId} lastCheckedAt format`);
    const checked = Date.parse(`${rule.lastCheckedAt}T00:00:00Z`);
    assert.equal(Number.isNaN(checked), false, `${rule.groundingId} lastCheckedAt parses`);
    // Not before the 2025 filing materials shipped, and not stamped in the future
    // (a future-dated "check" would be a fabricated signal — reject it).
    assert.ok(checked >= Date.parse("2025-01-01T00:00:00Z"), `${rule.groundingId} lastCheckedAt too old`);
    assert.ok(checked <= todayMs, `${rule.groundingId} lastCheckedAt is in the future`);
    assert.ok(String(rule.sourceUrl).startsWith("https://www.irs.gov/"), `${rule.groundingId} sourceUrl`);
  }
});
