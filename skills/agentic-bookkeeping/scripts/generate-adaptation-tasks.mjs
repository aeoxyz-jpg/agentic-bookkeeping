import { generateAdaptationTasks } from "./lib/adaptation-tasks.mjs";

const USAGE = "Usage: node scripts/generate-adaptation-tasks.mjs --project <path>";

function parseArgs(args) {
  let project;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--project") throw new Error(`Unknown argument: ${args[i]}\n${USAGE}`);
    const value = args[i + 1];
    if (!value || value.startsWith("-")) throw new Error(`Missing value for --project\n${USAGE}`);
    if (project !== undefined) throw new Error(`Duplicate argument: --project\n${USAGE}`);
    project = value; i += 1;
  }
  if (!project) throw new Error(`Missing required argument: --project\n${USAGE}`);
  return { project };
}

const { project } = parseArgs(process.argv.slice(2));
console.log(JSON.stringify(await generateAdaptationTasks({ project }), null, 2));
