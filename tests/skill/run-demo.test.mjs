import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEMO_CLI = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "run-demo.mjs");

async function tempTarget(t) {
  const base = await mkdtemp(join(tmpdir(), "run-demo-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  return join(base, "demo-project");
}

test("run-demo builds a passing CPA package end to end in a fresh folder", async (t) => {
  const project = await tempTarget(t);
  const run = spawnSync("node", [DEMO_CLI, "--project", project], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);

  const summary = JSON.parse(run.stdout);
  assert.equal(summary.status, "exported");
  assert.equal(summary.validation_status, "passed");
  assert.equal(summary.tax_year, 2025);

  const outputFiles = await readdir(join(project, "output"));
  assert.ok(outputFiles.includes("cpa_bookkeeping_package_2025.xlsx"));
  assert.ok(outputFiles.includes("package_manifest.json"));
  assert.ok(outputFiles.includes("cpa_bookkeeping_package_2025.zip"));

  const zipPath = join(project, "output", "cpa_bookkeeping_package_2025.zip");
  assert.match(execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" }), /No errors detected/);

  const manifest = JSON.parse(await readFile(join(project, "output", "package_manifest.json"), "utf8"));
  assert.equal(manifest.package_status, "CPA-ready");
});

test("run-demo refuses to write into a non-empty folder", async (t) => {
  const project = await tempTarget(t);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "user-data.csv"), "do not clobber\n");

  const run = spawnSync("node", [DEMO_CLI, "--project", project], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(`${run.stdout}${run.stderr}`, /non-empty|not empty|empty/i);
});
