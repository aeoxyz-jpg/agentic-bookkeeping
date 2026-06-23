import { applyMappings } from "./lib/source-adapter.mjs";

const USAGE = "Usage: node scripts/adapt-sources.mjs --project <path> --tax-year <year>";

function parseArgs(args) {
  const allowed = new Set(["--project", "--tax-year"]);
  const values = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (!allowed.has(flag)) throw new Error(`Unknown argument: ${flag}\n${USAGE}`);
    if (values.has(flag)) throw new Error(`Duplicate argument: ${flag}\n${USAGE}`);
    const value = args[i + 1];
    if (!value || value.startsWith("-")) throw new Error(`Missing value for ${flag}\n${USAGE}`);
    values.set(flag, value); i += 1;
  }
  const project = values.get("--project");
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  const rawYear = values.get("--tax-year");
  if (rawYear === undefined) throw new Error(`Missing required argument: --tax-year\n${USAGE}`);
  const taxYear = Number(rawYear);
  if (!/^\d{4}$/.test(rawYear) || taxYear < 2000 || taxYear > 2100) {
    throw new Error(`Tax year must be from 2000 through 2100\n${USAGE}`);
  }
  return { project, taxYear };
}

const { project, taxYear } = parseArgs(process.argv.slice(2));
console.log(JSON.stringify(await applyMappings({ project, taxYear }), null, 2));
