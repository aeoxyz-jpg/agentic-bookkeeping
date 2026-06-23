import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";

const NUMERIC_EXTENSIONS = new Set([".csv", ".xlsx"]);
const NUMERIC_CATEGORIES = new Set(["bank", "cards", "income", "tax_forms"]);

function projectPath(project, path) {
  return relative(project, path).replaceAll("\\", "/");
}

async function requireDirectory(path, label) {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Missing required ${label} directory: ${path}`);
    }
    throw error;
  }

  if (entry.isSymbolicLink()) {
    throw new Error(`Required ${label} directory cannot be a symbolic link: ${path}`);
  }
  if (!entry.isDirectory()) {
    throw new Error(`Required ${label} path is not a directory: ${path}`);
  }
}

async function requireSafeOutput(path, label) {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  if (entry.isSymbolicLink()) {
    throw new Error(`${label} cannot be a symbolic link: ${path}`);
  }
  if (!entry.isFile()) {
    throw new Error(`${label} must be a regular file: ${path}`);
  }
}

async function walk(directory, project) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(path, project)));
    } else if (entry.isFile()) {
      files.push(path);
    } else if (entry.isSymbolicLink()) {
      throw new Error(`Unsupported symbolic link in sources: ${projectPath(project, path)}`);
    } else {
      throw new Error(`Unsupported special entry in sources: ${projectPath(project, path)}`);
    }
  }

  return files;
}

export async function scanSources(project) {
  await requireDirectory(project, "project");
  const sourcesRoot = join(project, "sources");
  await requireDirectory(sourcesRoot, "sources");
  const files = await walk(sourcesRoot, project);
  const sources = [];

  for (const file of files) {
    const bytes = await readFile(file);
    const ext = extname(file).toLowerCase();
    const path = projectPath(project, file);
    const category = path.split(/[/\\]/)[1];
    sources.push({
      path,
      hash: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
      ext,
      numericEligible: NUMERIC_EXTENSIONS.has(ext) && NUMERIC_CATEGORIES.has(category),
    });
  }

  return sources.sort((left, right) => {
    if (left.path < right.path) return -1;
    if (left.path > right.path) return 1;
    return 0;
  });
}

export async function writeSourceInventory(project) {
  await requireDirectory(project, "project");
  const workRoot = join(project, "work");
  await requireDirectory(workRoot, "work");
  const inventoryPath = join(workRoot, "source_inventory.json");
  await requireSafeOutput(inventoryPath, "source_inventory.json");
  const sources = await scanSources(project);
  const inventory = {
    generatedAt: new Date().toISOString(),
    sources,
  };
  const temporaryPath = join(workRoot, `.source_inventory.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, `${JSON.stringify(inventory, null, 2)}\n`, { flag: "wx" });
    await requireDirectory(project, "project");
    await requireDirectory(workRoot, "work");
    await requireSafeOutput(inventoryPath, "source_inventory.json");
    await rename(temporaryPath, inventoryPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return sources;
}
