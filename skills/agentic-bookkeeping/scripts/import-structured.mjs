import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { createBookkeepingStore } from "./lib/sqlite-store.mjs";
import { importStructuredSources } from "./lib/structured-importer.mjs";

const USAGE = "Usage: node scripts/import-structured.mjs --project <path> [--tax-year <year>]";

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
  const taxYearArgument = values.get("--tax-year");
  if (
    taxYearArgument !== undefined &&
    (!/^\d{4}$/.test(taxYearArgument) ||
      Number(taxYearArgument) < 2000 ||
      Number(taxYearArgument) > 2100)
  ) {
    throw new Error(`Tax year must be from 2000 through 2100\n${USAGE}`);
  }
  return {
    project,
    taxYear: taxYearArgument === undefined ? undefined : Number(taxYearArgument),
  };
}

async function requireDirectory(path, label) {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
  if (!entry.isDirectory()) throw new Error(`${label} must be a directory: ${path}`);
}

async function validateProject(project) {
  await requireDirectory(project, "project");
  const canonicalProject = await realpath(project);
  const work = join(canonicalProject, "work");
  await requireDirectory(work, "work directory");
  const canonicalWork = await realpath(work);
  if (!canonicalWork.startsWith(`${canonicalProject}${sep}`)) {
    throw new Error(`work directory must remain inside project: ${work}`);
  }
  return { project: canonicalProject, database: join(canonicalWork, "bookkeeping.sqlite") };
}

function validateDatabaseEntry(entry, database) {
  if (entry.isSymbolicLink()) {
    throw new Error(`bookkeeping.sqlite cannot be a symbolic link: ${database}`);
  }
  if (!entry.isFile()) throw new Error(`bookkeeping.sqlite must be a regular file: ${database}`);
}

async function prepareDatabaseTarget(database) {
  try {
    const entry = await lstat(database);
    validateDatabaseEntry(entry, database);
    return { dev: entry.dev, ino: entry.ino, handle: null };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const handle = await open(
    database,
    fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_RDWR |
      (fsConstants.O_NOFOLLOW ?? 0),
    0o600
  );
  const entry = await handle.stat();
  validateDatabaseEntry(entry, database);
  return { dev: entry.dev, ino: entry.ino, handle };
}

async function validateDatabaseAfterOpen(database, expected) {
  const entry = await lstat(database);
  validateDatabaseEntry(entry, database);
  if (entry.dev !== expected.dev || entry.ino !== expected.ino) {
    throw new Error(`Database target changed during SQLite open: ${database}`);
  }
}

const options = parseArgs(process.argv.slice(2));
const validated = await validateProject(options.project);
options.project = validated.project;
const target = await prepareDatabaseTarget(validated.database);
let db;
try {
  // DatabaseSync accepts a path, not a file descriptor, so identity is rechecked after open;
  // without openat(dirfd), this detects swaps but cannot make path opening fully atomic.
  db = createBookkeepingStore(validated.database);
  await validateDatabaseAfterOpen(validated.database, target);
  await target.handle?.close();
  target.handle = null;
  const summary = await importStructuredSources(db, options);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await target.handle?.close();
  db?.close();
}
