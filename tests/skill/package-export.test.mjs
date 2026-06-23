import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBookkeepingStore } from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";
import { importStructuredSources } from "../../skills/agentic-bookkeeping/scripts/lib/structured-importer.mjs";
import { exportPackage } from "../../skills/agentic-bookkeeping/scripts/lib/package-export.mjs";

const EXPORT_CLI = join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "export-package.mjs");

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function csv(rows = [
  ["2025-01-10", "12.50", "Vendor A", "Checking", "Advertising", "100", "outflow"],
  ["2025-01-11", "20.00", "Vendor B", "Checking", "Advertising", "100", "outflow"],
]) {
  return Buffer.from([
    "date,amount,payee,account,category,business_use_pct,direction",
    ...rows.map((row) => row.map((value) => JSON.stringify(String(value))).join(",")),
    "",
  ].join("\n"));
}

async function passingProject(t, { accept = true } = {}) {
  const project = await mkdtemp(join(tmpdir(), "package-export-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  for (const directory of [
    "profile", "work", "output", "sources/bank", "sources/cards", "sources/income",
    "sources/tax_forms", "sources/receipts", "sources/mileage", "sources/home_office",
  ]) {
    await mkdir(join(project, directory), { recursive: true });
  }
  await writeFile(join(project, "profile", "business-profile.json"), '{"taxYear":2025,"status":"complete"}\n');
  const bytes = csv();
  const relativePath = "sources/bank/activity.csv";
  await writeFile(join(project, relativePath), bytes);
  await writeFile(join(project, "work", "source_inventory.json"), `${JSON.stringify({
    sources: [{ path: relativePath, hash: digest(bytes), size: bytes.length, ext: ".csv", numericEligible: true }],
  }, null, 2)}\n`);
  const database = join(project, "work", "bookkeeping.sqlite");
  const db = createBookkeepingStore(database);
  await importStructuredSources(db, { project, taxYear: 2025 });
  if (accept) {
    db.prepare("UPDATE expense_classifications SET review_status = 'Accepted', review_reason = ''").run();
    db.prepare("DELETE FROM review_items").run();
  }
  t.after(() => db.close());
  return { project, database, db, sourcePath: join(project, relativePath) };
}

test("exportPackage writes XLSX, manifest, and a valid ZIP for a passing project", async (t) => {
  const { project, db } = await passingProject(t);
  const result = await exportPackage(db, { project, taxYear: 2025 });

  assert.equal(result.status, "exported", JSON.stringify(result.validation?.blockers));
  assert.equal(result.validation.status, "passed");

  const outputDir = join(project, "output");
  const files = await readdir(outputDir);
  assert.ok(files.includes("cpa_bookkeeping_package_2025.xlsx"));
  assert.ok(files.includes("package_manifest.json"));
  assert.ok(files.includes("cpa_bookkeeping_package_2025.zip"));

  const manifest = JSON.parse(await readFile(join(outputDir, "package_manifest.json"), "utf8"));
  assert.equal(manifest.tax_year, 2025);
  assert.equal(manifest.validation_run_id, result.validation.run_id);
  assert.ok(Array.isArray(manifest.artifacts) && manifest.artifacts.length >= 1);

  // Every artifact hash in the manifest must match the file actually on disk.
  for (const artifact of manifest.artifacts) {
    const onDisk = await readFile(join(outputDir, artifact.name));
    assert.equal(digest(onDisk), artifact.sha256, `manifest hash for ${artifact.name}`);
  }

  // The ZIP must be a valid archive and contain the workbook plus the manifest.
  const zipPath = join(outputDir, "cpa_bookkeeping_package_2025.zip");
  assert.match(execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" }), /No errors detected/);
  const listing = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });
  assert.match(listing, /cpa_bookkeeping_package_2025\.xlsx/);
  assert.match(listing, /package_manifest\.json/);
  assert.match(listing, /validation_report\.json/);
});

test("exportPackage fails closed and writes no output artifacts when validation has blockers", async (t) => {
  const { project, db } = await passingProject(t);
  // Break source/ledger tie-out to force a hard blocker.
  db.prepare("UPDATE ledger_transactions SET amount = amount + 1 WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run();

  const result = await exportPackage(db, { project, taxYear: 2025 });
  assert.equal(result.status, "blocked");
  assert.equal(result.validation.status, "failed");
  assert.ok(result.validation.blockers.length > 0);

  // No CPA handoff artifacts may be produced.
  const outputFiles = await readdir(join(project, "output"));
  assert.deepEqual(outputFiles, []);

  // Validation reports are still published (source inventory and validation only).
  const reportStatus = JSON.parse(await readFile(join(project, "work", "validation_report.json"), "utf8")).status;
  assert.equal(reportStatus, "failed");
});

test("export-package.mjs CLI exits zero on a passing project and non-zero when blocked", async (t) => {
  const passing = await passingProject(t);
  const ok = spawnSync("node", [EXPORT_CLI, "--project", passing.project, "--tax-year", "2025"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).status, "exported");

  const blocked = await passingProject(t);
  blocked.db.prepare("UPDATE ledger_transactions SET amount = amount + 1 WHERE tx_id = (SELECT tx_id FROM ledger_transactions LIMIT 1)").run();
  const fail = spawnSync("node", [EXPORT_CLI, "--project", blocked.project, "--tax-year", "2025"], { encoding: "utf8" });
  assert.equal(fail.status, 1);
  assert.equal(JSON.parse(fail.stdout).status, "blocked");
});
