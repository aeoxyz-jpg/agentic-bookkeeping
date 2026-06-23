import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";

const skillRoot = "skills/agentic-bookkeeping";

test("agentic bookkeeping skill has trigger metadata and required folders", async () => {
  const skill = await readFile(`${skillRoot}/SKILL.md`, "utf8");
  assert.match(skill, /^---\nname: agentic-bookkeeping/m);
  assert.match(skill, /Schedule C/);
  assert.match(skill, /classification_proposals\.jsonl/);

  const openaiYaml = await readFile(`${skillRoot}/agents/openai.yaml`, "utf8");
  assert.match(openaiYaml, /Agentic Bookkeeping/);
  assert.match(
    openaiYaml,
    /short_description: "IRS-grounded Schedule C bookkeeping for CPA handoff\."/
  );
  assert.match(
    openaiYaml,
    /default_prompt: "Use \$agentic-bookkeeping to organize my Schedule C bookkeeping into a CPA-ready package\."/
  );

  for (const dir of ["references", "scripts", "assets/demo"]) {
    assert.equal((await stat(`${skillRoot}/${dir}`)).isDirectory(), true);
  }
});
