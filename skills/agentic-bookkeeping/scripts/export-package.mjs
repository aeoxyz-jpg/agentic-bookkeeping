import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  captureDatabaseSet,
  createStableDatabaseSnapshot,
  sameDatabaseSet,
} from "./lib/sqlite-snapshot.mjs";

const USAGE = "Usage: node scripts/export-package.mjs --project <path> [--tax-year <year>]";

function parseArgs(args) {
  const allowed = new Set(["--project", "--tax-year"]);
  const values = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!allowed.has(flag)) throw new Error(`Unknown argument: ${flag}\n${USAGE}`);
    if (values.has(flag)) throw new Error(`Duplicate argument: ${flag}\n${USAGE}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    values.set(flag, value);
    index += 1;
  }
  const project = values.get("--project");
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  const rawYear = values.get("--tax-year");
  return { project, taxYear: rawYear === undefined ? undefined : Number(rawYear) };
}

function failure(code, message) {
  return { status: "failed", code, message };
}

async function existingSafeProject(project) {
  let entry;
  try {
    entry = await lstat(project);
  } catch (error) {
    if (error.code === "ENOENT") throw Object.assign(new Error(`Project path does not exist: ${project}`), { lifecycleCode: "project_missing" });
    throw error;
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw Object.assign(new Error(`Project path must be a regular non-symbolic-link directory: ${project}`), { lifecycleCode: "project_unsafe" });
  }
}

function blockedSummary(validation) {
  return {
    status: "blocked",
    run_id: validation.run_id,
    tax_year: validation.tax_year,
    blockers: validation.blockers.map((item) => item.code),
    message: "Hard blockers remain; only validation reports were produced.",
  };
}

function exportedSummary(result) {
  return {
    status: "exported",
    run_id: result.validation.run_id,
    tax_year: result.manifest.tax_year,
    package_status: result.manifest.package_status,
    package_run_id: result.manifest.package_run_id,
    output_dir: result.outputDir,
    artifacts: result.manifest.artifacts.map((artifact) => artifact.name),
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    await existingSafeProject(options.project);
  } catch (error) {
    console.error(JSON.stringify(failure(error.lifecycleCode ?? "usage_invalid", error.message)));
    process.exitCode = 1;
    return;
  }

  const {
    prepareValidationContext,
    publishLifecycleFailure,
    ValidationLifecycleError,
  } = await import("./lib/package-validation.mjs");
  const { exportPackage } = await import("./lib/package-export.mjs");

  let context;
  try {
    context = await prepareValidationContext(options.project, options.taxYear);
  } catch (error) {
    if (error instanceof ValidationLifecycleError && error.validationContext?.work) {
      const result = await publishLifecycleFailure(error.validationContext, error.code, error.message);
      console.log(JSON.stringify(blockedSummary(result), null, 2));
    } else {
      console.error(JSON.stringify(failure(error.code ?? "lifecycle_invalid", error.message)));
    }
    process.exitCode = 1;
    return;
  }

  const database = join(context.work, "bookkeeping.sqlite");
  try {
    const entry = await lstat(database);
    if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`bookkeeping.sqlite must be a regular non-symbolic-link file: ${database}`);
  } catch (error) {
    const code = error.code === "ENOENT" ? "database_missing" : "database_unsafe";
    const message = error.code === "ENOENT" ? `bookkeeping.sqlite must already exist: ${database}` : error.message;
    const result = await publishLifecycleFailure(context, code, message);
    console.log(JSON.stringify(blockedSummary(result), null, 2));
    process.exitCode = 1;
    return;
  }

  let privateSnapshot;
  try {
    privateSnapshot = await createStableDatabaseSnapshot(database);
  } catch (error) {
    const result = await publishLifecycleFailure(context, error.snapshotCode ?? "database_snapshot_failed", error.message);
    console.log(JSON.stringify(blockedSummary(result), null, 2));
    process.exitCode = 1;
    return;
  }

  let db;
  try {
    db = new DatabaseSync(privateSnapshot.snapshot, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    const result = await exportPackage(db, options);
    db.close();
    db = null;
    const finalSource = await captureDatabaseSet(database);
    if (!sameDatabaseSet(privateSnapshot.sourceState, finalSource)) {
      throw Object.assign(new Error("Authoritative SQLite main/WAL/SHM files changed during export"), {
        snapshotCode: "database_snapshot_unstable",
      });
    }
    if (result.status === "exported") {
      console.log(JSON.stringify(exportedSummary(result), null, 2));
    } else {
      console.log(JSON.stringify(blockedSummary(result.validation), null, 2));
      process.exitCode = 1;
    }
  } catch (error) {
    const result = await publishLifecycleFailure(context, error.snapshotCode ?? "export_failed", error.message);
    console.log(JSON.stringify(blockedSummary(result), null, 2));
    process.exitCode = 1;
  } finally {
    db?.close();
    await rm(privateSnapshot.directory, { recursive: true, force: true });
  }
}

await main();
