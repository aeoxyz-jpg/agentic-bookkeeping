import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { normalizeRows, toCanonicalCSV, accountInfoForFile, isRecognizedAccountFile } from "./lib/source-normalizer.mjs";

const USAGE = "Usage: node scripts/normalize-sources.mjs --project <path> --input <dir>";

function parseArgs(args) {
  const allowed = new Set(["--project", "--input"]);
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
  const input = values.get("--input");
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  if (!input) throw new Error(`Missing required argument: --input\n${USAGE}`);
  return { project, input };
}

async function requireInputDir(dir) {
  let entry;
  try {
    entry = await stat(dir);
  } catch {
    throw new Error(`--input directory does not exist: ${dir}`);
  }
  if (!entry.isDirectory()) throw new Error(`--input must be a directory: ${dir}`);
}

const { project, input } = parseArgs(process.argv.slice(2));
await requireInputDir(input);
const entries = (await readdir(input)).filter((f) => f.toLowerCase().endsWith(".csv")).sort();

let written = 0;
for (const fileName of entries) {
  if (!isRecognizedAccountFile(fileName)) continue; // evidence CSV — skip
  const info = accountInfoForFile(fileName);
  const csvText = await readFile(join(input, fileName), "utf8");
  const rows = normalizeRows(csvText, fileName);
  const destDir = join(project, "sources", info.kind);
  await mkdir(destDir, { recursive: true });
  await writeFile(join(destDir, fileName), toCanonicalCSV(rows));
  written += 1;
}

console.log(JSON.stringify({ project, input, filesWritten: written }, null, 2));
