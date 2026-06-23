import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const initScript = "skills/agentic-bookkeeping/scripts/init-project.mjs";
const scanScript = "skills/agentic-bookkeeping/scripts/scan-sources.mjs";

async function initProject(project, taxYear = "2025") {
  return execFileAsync("node", [initScript, "--project", project, "--tax-year", taxYear]);
}

async function scanProject(project) {
  await execFileAsync("node", [scanScript, "--project", project]);
  return JSON.parse(await readFile(join(project, "work", "source_inventory.json"), "utf8"));
}

test("project folder CLIs require their documented arguments", async () => {
  await assert.rejects(
    execFileAsync("node", [initScript]),
    (error) => error.code === 1 && /Usage:.*--project <path>.*--tax-year <year>/.test(error.stderr)
  );
  await assert.rejects(
    execFileAsync("node", [scanScript]),
    (error) => error.code === 1 && /Usage:.*--project <path>/.test(error.stderr)
  );
});

test("project folder CLIs reject malformed argument lists", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");

  const cases = [
    {
      script: initScript,
      args: ["--project", project, "--tax-year", "2025", "--unknown", "value"],
      error: /Unknown argument: --unknown/,
    },
    {
      script: initScript,
      args: ["--project", project, "--project", project, "--tax-year", "2025"],
      error: /Duplicate argument: --project/,
    },
    {
      script: initScript,
      args: ["--project", project, "--tax-year", "--unknown"],
      error: /Missing value for --tax-year/,
    },
    {
      script: scanScript,
      args: ["--project", project, "--unknown", "value"],
      error: /Unknown argument: --unknown/,
    },
    {
      script: scanScript,
      args: ["--project", project, "--project", project],
      error: /Duplicate argument: --project/,
    },
    {
      script: scanScript,
      args: ["--project", "--unknown"],
      error: /Missing value for --project/,
    },
  ];

  for (const { script, args, error } of cases) {
    await assert.rejects(
      execFileAsync("node", [script, ...args]),
      (failure) => failure.code === 1 && error.test(failure.stderr)
    );
  }
});

test("init-project validates tax years from 2000 through 2100 before creating files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-years-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const taxYear of ["1999", "2101", "20x5"]) {
    const project = join(root, taxYear);
    await assert.rejects(
      execFileAsync("node", [
        initScript,
        "--project",
        project,
        "--tax-year",
        taxYear,
      ]),
      (failure) => failure.code === 1 && /Tax year must be a four-digit year from 2000 through 2100/.test(failure.stderr)
    );
    await assert.rejects(stat(project), { code: "ENOENT" });
  }
});

test("init-project preserves a valid matching profile and rejects a symlink destination", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const profilePath = join(project, "profile", "business-profile.json");

  await execFileAsync("node", [initScript, "--project", project, "--tax-year", "2025"]);
  const existingProfile = '{\n  "taxYear": 2025,\n  "status": "complete",\n  "businessName": "Existing"\n}\n';
  await writeFile(profilePath, existingProfile);
  await execFileAsync("node", [initScript, "--project", project, "--tax-year", "2025"]);
  assert.equal(await readFile(profilePath, "utf8"), existingProfile);

  const target = join(root, "outside-profile.json");
  const targetContents = '{"outside":true}\n';
  await writeFile(target, targetContents);
  await rm(profilePath);
  await symlink(target, profilePath);

  await assert.rejects(
    execFileAsync("node", [initScript, "--project", project, "--tax-year", "2025"]),
    (failure) => failure.code === 1 && /symbolic link.*business-profile\.json/i.test(failure.stderr)
  );
  assert.equal(await readFile(target, "utf8"), targetContents);
});

test("init-project rejects malformed, invalid, and mismatched existing profiles", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-invalid-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const profilePath = join(project, "profile", "business-profile.json");
  await initProject(project);

  const cases = [
    ["{", /business-profile\.json is not valid JSON/],
    ['{"status":"complete"}\n', /business-profile\.json must contain a valid integer taxYear/],
    ['{"taxYear":"2025"}\n', /business-profile\.json must contain a valid integer taxYear/],
    ['{"taxYear":1999}\n', /business-profile\.json must contain a valid integer taxYear/],
    ['{"taxYear":2024}\n', /business-profile\.json taxYear 2024 does not match requested tax year 2025/],
  ];

  for (const [contents, error] of cases) {
    await writeFile(profilePath, contents);
    await assert.rejects(
      initProject(project),
      (failure) => failure.code === 1 && error.test(failure.stderr)
    );
    assert.equal(await readFile(profilePath, "utf8"), contents);
  }
});

test("init-project rejects symlinked project and profile directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-init-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectTarget = join(root, "project-target");
  const linkedProject = join(root, "linked-project");
  await mkdir(projectTarget);
  await symlink(projectTarget, linkedProject);
  await assert.rejects(
    initProject(linkedProject),
    (failure) => failure.code === 1 && /project directory.*symbolic link/i.test(failure.stderr)
  );

  const project = join(root, "project");
  const profileTarget = join(root, "profile-target");
  await mkdir(project);
  await mkdir(profileTarget);
  await symlink(profileTarget, join(project, "profile"));
  await assert.rejects(
    initProject(project),
    (failure) => failure.code === 1 && /profile directory.*symbolic link/i.test(failure.stderr)
  );
  await assert.rejects(stat(join(profileTarget, "business-profile.json")), { code: "ENOENT" });
});

test("init-project and scan-sources create the folder and inventory contracts", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-"));
  t.after(() => rm(project, { recursive: true, force: true }));

  const { stdout: initStdout } = await execFileAsync("node", [
    initScript,
    "--project",
    project,
    "--tax-year",
    "2025",
  ]);

  for (const directory of [
    "profile",
    "sources/bank",
    "sources/cards",
    "sources/income",
    "sources/tax_forms",
    "sources/receipts",
    "sources/mileage",
    "sources/home_office",
    "work",
    "output",
  ]) {
    assert.equal((await stat(join(project, directory))).isDirectory(), true, directory);
  }

  assert.deepEqual(JSON.parse(initStdout), {
    project,
    taxYear: 2025,
    status: "initialized",
  });
  assert.deepEqual(
    JSON.parse(await readFile(join(project, "profile", "business-profile.json"), "utf8")),
    { taxYear: 2025, status: "profile-required" }
  );

  const csv = "date,description,amount\n2025-01-01,Google Ads,100\n";
  const pdf = "mock pdf bytes\n";
  await mkdir(join(project, "sources", "cards", "2025"));
  await writeFile(join(project, "sources", "cards", "2025", "card.CSV"), csv);
  await writeFile(join(project, "sources", "receipts", "receipt.PDF"), pdf);

  const { stdout: scanStdout } = await execFileAsync("node", [
    scanScript,
    "--project",
    project,
  ]);
  assert.deepEqual(JSON.parse(scanStdout), { project, sourceCount: 2 });

  const inventory = JSON.parse(
    await readFile(join(project, "work", "source_inventory.json"), "utf8")
  );
  assert.equal(new Date(inventory.generatedAt).toISOString(), inventory.generatedAt);
  assert.deepEqual(
    inventory.sources.map(({ path }) => path),
    ["sources/cards/2025/card.CSV", "sources/receipts/receipt.PDF"]
  );
  assert.deepEqual(
    inventory.sources.map(({ path, size, ext, numericEligible }) => ({
      path,
      size,
      ext,
      numericEligible,
    })),
    [
      {
        path: "sources/cards/2025/card.CSV",
        size: Buffer.byteLength(csv),
        ext: ".csv",
        numericEligible: true,
      },
      {
        path: "sources/receipts/receipt.PDF",
        size: Buffer.byteLength(pdf),
        ext: ".pdf",
        numericEligible: false,
      },
    ]
  );
  for (const source of inventory.sources) {
    assert.match(source.hash, /^[0-9a-f]{64}$/);
  }
});

test("numeric eligibility requires a structured top-level source category", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-eligibility-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await initProject(project);

  const files = [
    ["sources/bank/bank.csv", true],
    ["sources/cards/Z.csv", true],
    ["sources/cards/a.csv", true],
    ["sources/tax_forms/form.XLSX", true],
    ["sources/receipts/receipt.csv", false],
    ["sources/mileage/miles.xlsx", false],
    ["sources/home_office/home.csv", false],
    ["sources/income/evidence.pdf", false],
  ];
  for (const [path] of files) await writeFile(join(project, path), path);

  const { sources } = await scanProject(project);
  const eligibility = new Map(sources.map((source) => [source.path, source.numericEligible]));
  for (const [path, numericEligible] of files) {
    assert.equal(eligibility.get(path), numericEligible, path);
  }
  assert.equal(sources.every((source) => !source.path.includes("\\")), true);
  assert.equal(
    sources.findIndex((source) => source.path === "sources/cards/Z.csv") <
      sources.findIndex((source) => source.path === "sources/cards/a.csv"),
    true,
    "paths must use locale-independent code-point ordering"
  );
});

test("source hashes track exact content while repeated source payloads stay deterministic", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-hashes-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await initProject(project);
  const sourcePath = join(project, "sources", "income", "income.csv");

  await writeFile(sourcePath, "alpha");
  const first = await scanProject(project);
  assert.equal(first.sources[0].hash, createHash("sha256").update("alpha").digest("hex"));
  assert.equal(first.sources[0].size, Buffer.byteLength("alpha"));

  await writeFile(sourcePath, "bravo");
  const second = await scanProject(project);
  assert.equal(second.sources[0].hash, createHash("sha256").update("bravo").digest("hex"));
  assert.notEqual(second.sources[0].hash, first.sources[0].hash);
  assert.equal(second.sources[0].size, Buffer.byteLength("bravo"));

  const third = await scanProject(project);
  assert.deepEqual(third.sources, second.sources);
  assert.equal(new Date(second.generatedAt).toISOString(), second.generatedAt);
  assert.equal(new Date(third.generatedAt).toISOString(), third.generatedAt);
});

test("scan-sources rejects symlinks with their paths", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-entries-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await initProject(project);
  const linkPath = join(project, "sources", "cards", "linked.csv");
  const targetPath = join(project, "target.csv");
  await writeFile(targetPath, "amount\n10\n");
  await symlink(targetPath, linkPath);

  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", project]),
    (failure) => failure.code === 1 && /Unsupported symbolic link.*sources\/cards\/linked\.csv/.test(failure.stderr)
  );
});

test(
  "scan-sources rejects unsupported POSIX special entries with their paths",
  { skip: process.platform === "win32" },
  async (t) => {
    const project = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-special-entries-"));
    t.after(() => rm(project, { recursive: true, force: true }));
    await initProject(project);
    const fifoPath = join(project, "sources", "cards", "transactions.pipe");
    await execFileAsync("mkfifo", [fifoPath]);
    await assert.rejects(
      execFileAsync("node", [scanScript, "--project", project]),
      (failure) => failure.code === 1 && /Unsupported special entry.*sources\/cards\/transactions\.pipe/.test(failure.stderr)
    );
  }
);

test("scan-sources rejects symlinked project and work directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-scan-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectTarget = join(root, "project-target");
  await mkdir(join(projectTarget, "sources", "cards"), { recursive: true });
  await mkdir(join(projectTarget, "work"));
  const linkedProject = join(root, "linked-project");
  await symlink(projectTarget, linkedProject);
  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", linkedProject]),
    (failure) => failure.code === 1 && /project directory.*symbolic link/i.test(failure.stderr)
  );

  const project = join(root, "project");
  await initProject(project);
  const workTarget = join(root, "work-target");
  await mkdir(workTarget);
  await rm(join(project, "work"), { recursive: true });
  await symlink(workTarget, join(project, "work"));
  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", project]),
    (failure) => failure.code === 1 && /work directory.*symbolic link/i.test(failure.stderr)
  );
});

test("scan-sources never follows or overwrites a symlinked inventory target", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-inventory-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  await initProject(project);
  const target = join(root, "outside-inventory.json");
  const targetContents = '{"outside":true}\n';
  await writeFile(target, targetContents);
  await symlink(target, join(project, "work", "source_inventory.json"));

  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", project]),
    (failure) => failure.code === 1 && /source_inventory\.json.*symbolic link/i.test(failure.stderr)
  );
  assert.equal(await readFile(target, "utf8"), targetContents);
});

test("scan-sources reports missing project contract directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-bookkeeping-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missingSources = join(root, "missing-sources");
  await mkdir(join(missingSources, "work"), { recursive: true });
  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", missingSources]),
    (failure) => failure.code === 1 && /Missing required sources directory:.*sources/.test(failure.stderr)
  );

  const missingWork = join(root, "missing-work");
  await mkdir(join(missingWork, "sources", "cards"), { recursive: true });
  await assert.rejects(
    execFileAsync("node", [scanScript, "--project", missingWork]),
    (failure) => failure.code === 1 && /Missing required work directory:.*work/.test(failure.stderr)
  );
});
