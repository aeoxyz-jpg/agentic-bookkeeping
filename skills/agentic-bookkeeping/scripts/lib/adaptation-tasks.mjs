import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { CANONICAL_HEADERS, parseRawCsv, parseRawXlsx } from "./source-adapter.mjs";

const SAMPLE_ROW_LIMIT = 5;
const ALLOWED_DIRECTION_RULES = ["sign", "dual_columns", "all_inflow", "all_outflow"];

export async function generateAdaptationTasks({ project } = {}) {
  if (!project) throw new Error("generateAdaptationTasks requires project");
  const workDir = join(project, "work");
  const inventory = JSON.parse(await readFile(join(workDir, "source_inventory.json"), "utf8"));
  const tasks = [];
  for (const source of inventory.sources) {
    if (!source.numericEligible) continue;
    const ext = extname(source.path).toLowerCase();
    const bytes = await readFile(join(project, ...source.path.split("/")));
    const parsed = ext === ".xlsx"
      ? await parseRawXlsx(bytes)
      : parseRawCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    tasks.push({
      source: source.path,
      kind: source.path.split("/")[1],
      ext,
      headers: parsed.headers,
      sampleRows: parsed.rows.slice(0, SAMPLE_ROW_LIMIT),
      canonicalSchema: [...CANONICAL_HEADERS],
      allowedDirectionRules: [...ALLOWED_DIRECTION_RULES],
    });
  }
  const contents = tasks.length ? `${tasks.map((t) => JSON.stringify(t)).join("\n")}\n` : "";
  const path = join(workDir, "adaptation_tasks.jsonl");
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { flag: "wx" }).catch(async (e) => {
    await rm(temporary, { force: true }); throw e;
  });
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return { sourceCount: tasks.length };
}
