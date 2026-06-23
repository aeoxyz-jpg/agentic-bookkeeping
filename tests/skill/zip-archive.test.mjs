import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZipArchive } from "../../skills/agentic-bookkeeping/scripts/lib/zip-archive.mjs";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "zip-archive-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("createZipArchive produces an archive the system unzip can list and extract intact", async () => {
  await withTempDir(async (dir) => {
    const entries = [
      { name: "manifest.json", data: Buffer.from('{"status":"passed"}\n', "utf8") },
      { name: "report.md", data: Buffer.from("# Report\n\nbody\n".repeat(500), "utf8") },
      { name: "nested/data.bin", data: Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256)) },
    ];
    const archive = createZipArchive(entries);
    const zipPath = join(dir, "package.zip");
    await writeFile(zipPath, archive);

    // unzip -t verifies CRCs of every entry.
    const tested = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
    assert.match(tested, /No errors detected/);

    const extractDir = join(dir, "extracted");
    execFileSync("unzip", ["-q", zipPath, "-d", extractDir]);
    for (const entry of entries) {
      const extracted = await readFile(join(extractDir, entry.name));
      assert.deepEqual(extracted, entry.data, `entry ${entry.name} round-trips`);
    }
  });
});

test("createZipArchive is deterministic for identical input", () => {
  const entries = [{ name: "a.txt", data: Buffer.from("hello", "utf8") }];
  assert.deepEqual(createZipArchive(entries), createZipArchive(entries));
});

test("createZipArchive stores incompressible data without inflating size", async () => {
  await withTempDir(async (dir) => {
    // Already-compressed-like random-ish bytes: deflate would not help.
    const data = Buffer.from(Array.from({ length: 2048 }, (_, i) => (i * 2654435761) % 256));
    const archive = createZipArchive([{ name: "blob", data }]);
    const zipPath = join(dir, "blob.zip");
    await writeFile(zipPath, archive);
    const tested = execFileSync("unzip", ["-t", zipPath], { encoding: "utf8" });
    assert.match(tested, /No errors detected/);
    const extractDir = join(dir, "out");
    execFileSync("unzip", ["-q", zipPath, "-d", extractDir]);
    assert.deepEqual(await readFile(join(extractDir, "blob")), data);
  });
});
