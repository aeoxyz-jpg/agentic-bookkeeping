import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { generateAdaptationTasks } from "../../skills/agentic-bookkeeping/scripts/lib/adaptation-tasks.mjs";

test("generateAdaptationTasks emits header + bounded sample per eligible source", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "adapt-tasks-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "work"), { recursive: true });
  await mkdir(join(project, "sources", "bank"), { recursive: true });
  const raw = "Posting Date,Description,Amount\n" +
    Array.from({ length: 9 }, (_, i) => `0${i + 1}/0${i + 1}/2025,Row ${i},${i}.00`).join("\n") + "\n";
  await writeFile(join(project, "sources", "bank", "chase.csv"), raw);
  const hash = createHash("sha256").update(raw).digest("hex");
  await writeFile(join(project, "work", "source_inventory.json"), JSON.stringify({
    generatedAt: "2026-01-01T00:00:00.000Z",
    sources: [{ path: "sources/bank/chase.csv", hash, size: raw.length, ext: ".csv", numericEligible: true }],
  }, null, 2) + "\n");

  await generateAdaptationTasks({ project });
  const tasks = (await readFile(join(project, "work", "adaptation_tasks.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].source, "sources/bank/chase.csv");
  assert.deepEqual(tasks[0].headers, ["Posting Date", "Description", "Amount"]);
  assert.equal(tasks[0].sampleRows.length, 5);
  assert.ok(tasks[0].allowedDirectionRules.includes("dual_columns"));
  assert.ok(tasks[0].canonicalSchema.includes("direction"));
});
