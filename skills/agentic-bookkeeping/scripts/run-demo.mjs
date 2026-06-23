import { copyFile, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBookkeepingStore } from "./lib/sqlite-store.mjs";
import { writeSourceInventory } from "./lib/source-scanner.mjs";
import { importStructuredSources } from "./lib/structured-importer.mjs";
import { generateClassificationTasks } from "./lib/classification-tasks.mjs";
import { importClassificationProposals } from "./lib/proposal-importer.mjs";
import { exportPackage } from "./lib/package-export.mjs";
import { readFile } from "node:fs/promises";

const USAGE = "Usage: node scripts/run-demo.mjs --project <empty-or-new-folder> [--tax-year <year>]";
const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEMO_TAX_YEAR = 2025;

// Demo fixtures live in the skill so installation validation never depends on a
// user tax project. Each entry is copied into the target project's sources tree.
const DEMO_SOURCES = ["sources/bank/activity.csv"];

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
  const taxYear = rawYear === undefined ? DEMO_TAX_YEAR : Number(rawYear);
  if (!Number.isInteger(taxYear) || taxYear < 2000 || taxYear > 2100) {
    throw new Error(`Tax year must be an integer from 2000 through 2100\n${USAGE}`);
  }
  return { project, taxYear };
}

async function requireFreshTarget(project) {
  let entry;
  try {
    entry = await lstat(project);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Demo project path must be a regular directory: ${project}`);
  }
  const contents = await readdir(project);
  if (contents.length > 0) {
    throw new Error(`Refusing to run the demo in a non-empty folder; choose a new or empty folder: ${project}`);
  }
}

async function scaffoldProject(project, taxYear) {
  for (const directory of [
    "profile", "work", "output", "sources/bank", "sources/cards", "sources/income",
    "sources/tax_forms", "sources/receipts", "sources/mileage", "sources/home_office",
  ]) {
    await mkdir(join(project, directory), { recursive: true });
  }
  await writeFile(
    join(project, "profile", "business-profile.json"),
    `${JSON.stringify({ taxYear, status: "complete", industryProfile: "consultant_freelancer" }, null, 2)}\n`,
    { flag: "wx" }
  );
  for (const relative of DEMO_SOURCES) {
    await copyFile(join(SKILL_ROOT, "assets", "demo", relative), join(project, relative));
  }
}

// Stand in for the Codex/Claude classification step: accept every demo
// transaction with a deterministic, source-supported Advertising proposal that
// matches the canonical tasks emitted by generate-classification-tasks.
async function writeDemoProposals(project) {
  const tasksText = await readFile(join(project, "work", "classification_tasks.jsonl"), "utf8");
  const tasks = tasksText.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const batches = tasks.map((task) => ({
    batch_id: task.batch_id,
    task_digest: task.task_digest,
    model_context: { prompt_version: "classification-demo-v1", taxonomy_version: task.taxonomy_version },
    proposals: task.transactions.map((transaction) => ({
      tx_id: transaction.tx_id,
      proposed_category: "Advertising",
      proposed_business_use_pct: 100,
      confidence: 0.97,
      grounding_id: "irs_2025_schedule_c_instructions",
      reason: "Demo fixture: source-supported advertising expense.",
      needs_user_question: false,
      question: "",
    })),
  }));
  await writeFile(
    join(project, "work", "classification_proposals.jsonl"),
    `${batches.map((batch) => JSON.stringify(batch)).join("\n")}\n`
  );
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    await requireFreshTarget(options.project);
  } catch (error) {
    console.error(JSON.stringify({ status: "failed", message: error.message }));
    process.exitCode = 1;
    return;
  }

  const { project, taxYear } = options;
  let db;
  try {
    await scaffoldProject(project, taxYear);
    await writeSourceInventory(project);
    db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
    await importStructuredSources(db, { project, taxYear });
    await generateClassificationTasks(db, { project, taxYear });
    await writeDemoProposals(project);
    await importClassificationProposals(db, { project, taxYear });
    const result = await exportPackage(db, { project, taxYear });
    db.close();
    db = null;

    if (result.status !== "exported") {
      console.log(JSON.stringify({
        status: "blocked",
        validation_status: result.validation.status,
        tax_year: taxYear,
        blockers: result.validation.blockers.map((item) => item.code),
      }, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({
      status: "exported",
      validation_status: result.validation.status,
      tax_year: taxYear,
      package_status: result.manifest.package_status,
      output_dir: result.outputDir,
      artifacts: result.manifest.artifacts.map((artifact) => artifact.name),
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ status: "failed", message: error.message }));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

await main();
