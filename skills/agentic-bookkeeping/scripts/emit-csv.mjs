import { lstat, realpath, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createBookkeepingStore, listTransactions } from "./lib/sqlite-store.mjs";
import {
  buildCategorizedRows, buildScheduleCRows, toCSV, applyProposalOverrides,
  CATEGORIZED_HEADERS, SCHEDULE_C_HEADERS,
} from "./lib/csv-emitter.mjs";

const USAGE = "Usage: node scripts/emit-csv.mjs --project <path> --llc <id> [--tax-year <year>]";

function parseArgs(args) {
  const allowed = new Set(["--project", "--llc", "--tax-year"]);
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (!allowed.has(flag)) throw new Error(`Unknown argument: ${flag}\n${USAGE}`);
    if (values.has(flag)) throw new Error(`Duplicate argument: ${flag}\n${USAGE}`);
    const value = args[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    values.set(flag, value);
    i += 1;
  }
  const project = values.get("--project");
  const llc = values.get("--llc");
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  if (!llc) throw new Error(`Missing required argument: --llc\n${USAGE}`);
  const taxYearArg = values.get("--tax-year");
  return { project, llc, taxYear: taxYearArg === undefined ? undefined : Number(taxYearArg) };
}

const { project, llc, taxYear } = parseArgs(process.argv.slice(2));
const entry = await lstat(project);
if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`project must be a directory: ${project}`);
const canonical = await realpath(project);
const database = join(canonical, "work", "bookkeeping.sqlite");
const outDir = join(canonical, "output");

const db = createBookkeepingStore(database);
try {
  const rawRows = listTransactions(db, taxYear === undefined ? {} : { taxYear });
  const proposalByTx = new Map(
    db.prepare("SELECT tx_id, proposed_category FROM classification_proposals").all()
      .map((r) => [r.tx_id, r.proposed_category])
  );
  const storeRows = applyProposalOverrides(rawRows, proposalByTx);
  const categorized = buildCategorizedRows(storeRows, llc);
  const scheduleC = buildScheduleCRows(storeRows);
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "categorized_transactions.csv"), toCSV(CATEGORIZED_HEADERS, categorized));
  await writeFile(join(outDir, "schedule_c_summary.csv"), toCSV(SCHEDULE_C_HEADERS, scheduleC));
  console.log(JSON.stringify({ project: canonical, llc, categorizedRows: categorized.length, scheduleCRows: scheduleC.length }, null, 2));
} finally {
  db.close();
}
