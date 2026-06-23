import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const USAGE = "Usage: node scripts/init-project.mjs --project <path> --tax-year <year>";

function failUsage(message) {
  throw new Error(`${message}\n${USAGE}`);
}

function parseArgs(args) {
  const allowed = new Set(["--project", "--tax-year"]);
  const values = new Map();

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!allowed.has(flag)) failUsage(`Unknown argument: ${flag}`);
    if (values.has(flag)) failUsage(`Duplicate argument: ${flag}`);

    const value = args[index + 1];
    if (!value || value.startsWith("-")) failUsage(`Missing value for ${flag}`);
    values.set(flag, value);
    index += 1;
  }

  for (const flag of allowed) {
    if (!values.has(flag)) failUsage(`Missing required argument: ${flag}`);
  }

  return {
    project: values.get("--project"),
    taxYear: values.get("--tax-year"),
  };
}

async function ensureDirectory(path, label, { recursive = false } = {}) {
  let destination;
  try {
    destination = await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(path, { recursive });
    destination = await lstat(path);
  }

  if (destination.isSymbolicLink()) {
    throw new Error(`${label} directory cannot be a symbolic link: ${path}`);
  }
  if (!destination.isDirectory()) {
    throw new Error(`${label} path is not a directory: ${path}`);
  }
}

async function createProfile(profilePath, profile) {
  try {
    await writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;

    const destination = await lstat(profilePath);
    if (destination.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link for business-profile.json: ${profilePath}`);
    }
    if (!destination.isFile()) {
      throw new Error(`business-profile.json must be a regular file: ${profilePath}`);
    }

    const contents = await readFile(profilePath, "utf8");
    let existingProfile;
    try {
      existingProfile = JSON.parse(contents);
    } catch {
      throw new Error(`business-profile.json is not valid JSON: ${profilePath}`);
    }
    if (
      existingProfile === null ||
      typeof existingProfile !== "object" ||
      Array.isArray(existingProfile) ||
      !Number.isInteger(existingProfile.taxYear) ||
      existingProfile.taxYear < 2000 ||
      existingProfile.taxYear > 2100
    ) {
      throw new Error(
        `business-profile.json must contain a valid integer taxYear from 2000 through 2100: ${profilePath}`
      );
    }
    if (existingProfile.taxYear !== profile.taxYear) {
      throw new Error(
        `business-profile.json taxYear ${existingProfile.taxYear} does not match requested tax year ${profile.taxYear}: ${profilePath}`
      );
    }
  }
}

const { project, taxYear: taxYearArg } = parseArgs(process.argv.slice(2));
// Folder mode supports contemporary and near-future tax years only.
if (!/^\d{4}$/.test(taxYearArg) || Number(taxYearArg) < 2000 || Number(taxYearArg) > 2100) {
  failUsage("Tax year must be a four-digit year from 2000 through 2100");
}
const taxYear = Number(taxYearArg);

await ensureDirectory(project, "project", { recursive: true });
for (const [directory, label] of [
  ["profile", "profile"],
  ["sources", "sources"],
  ["sources/bank", "sources/bank"],
  ["sources/cards", "sources/cards"],
  ["sources/income", "sources/income"],
  ["sources/tax_forms", "sources/tax_forms"],
  ["sources/receipts", "sources/receipts"],
  ["sources/mileage", "sources/mileage"],
  ["sources/home_office", "sources/home_office"],
  ["work", "work"],
  ["output", "output"],
]) {
  await ensureDirectory(join(project, directory), label);
}

const profile = {
  taxYear,
  status: "profile-required",
};
await createProfile(join(project, "profile", "business-profile.json"), profile);

console.log(
  JSON.stringify({ project, taxYear: profile.taxYear, status: "initialized" }, null, 2)
);
