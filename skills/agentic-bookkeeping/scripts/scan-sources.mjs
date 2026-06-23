import { writeSourceInventory } from "./lib/source-scanner.mjs";

const USAGE = "Usage: node scripts/scan-sources.mjs --project <path>";

function failUsage(message) {
  throw new Error(`${message}\n${USAGE}`);
}

function parseArgs(args) {
  let project;

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== "--project") failUsage(`Unknown argument: ${flag}`);
    if (project !== undefined) failUsage("Duplicate argument: --project");

    const value = args[index + 1];
    if (!value || value.startsWith("-")) failUsage("Missing value for --project");
    project = value;
    index += 1;
  }

  if (project === undefined) failUsage("Missing required argument: --project");
  return project;
}

const project = parseArgs(process.argv.slice(2));
const sources = await writeSourceInventory(project);
console.log(JSON.stringify({ project, sourceCount: sources.length }, null, 2));
