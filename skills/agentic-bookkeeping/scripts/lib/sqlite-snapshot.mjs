import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Audit-safe SQLite snapshotting. Read-only consumers (validation, export) must
// never open or mutate the authoritative database directly; instead they copy a
// byte-stable main/WAL/SHM set into a private temp directory and read from there.
// This prevents creating or touching -wal/-shm sidecars in the project folder
// and lets callers prove the source did not change while it was being read.

function sameFileState(left, right) {
  return left.exists === right.exists && (!left.exists || (
    left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.hash === right.hash
  ));
}

async function captureFile(path, required) {
  let pathEntry;
  try {
    pathEntry = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT" && !required) return { exists: false, path };
    throw error;
  }
  if (pathEntry.isSymbolicLink() || !pathEntry.isFile()) {
    throw new Error(`SQLite snapshot source must be a regular non-symbolic-link file: ${path}`);
  }
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const before = await handle.stat();
    if (!before.isFile() || before.dev !== pathEntry.dev || before.ino !== pathEntry.ino) {
      throw new Error(`SQLite snapshot source changed before read: ${path}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const pathAfter = await lstat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || pathAfter.isSymbolicLink() ||
        pathAfter.dev !== after.dev || pathAfter.ino !== after.ino) {
      throw new Error(`SQLite snapshot source changed during read: ${path}`);
    }
    return {
      exists: true,
      path,
      bytes,
      dev: after.dev,
      ino: after.ino,
      size: after.size,
      mtimeMs: after.mtimeMs,
      hash: createHash("sha256").update(bytes).digest("hex"),
    };
  } finally {
    await handle?.close();
  }
}

export async function captureDatabaseSet(database) {
  return {
    main: await captureFile(database, true),
    wal: await captureFile(`${database}-wal`, false),
    shm: await captureFile(`${database}-shm`, false),
  };
}

export function sameDatabaseSet(left, right) {
  return ["main", "wal", "shm"].every((key) => sameFileState(left[key], right[key]));
}

async function writeSnapshotFile(path, bytes) {
  const handle = await open(
    path,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function createStableDatabaseSnapshot(database, attempts = 3) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const captured = await captureDatabaseSet(database);
    const confirmed = await captureDatabaseSet(database);
    if (process.env.BOOKKEEPING_VALIDATION_SNAPSHOT_FAULT === "unstable" ||
        !sameDatabaseSet(captured, confirmed)) continue;
    const directory = await mkdtemp(join(tmpdir(), "bookkeeping-validation-snapshot-"));
    const snapshot = join(directory, `${randomUUID()}-${basename(database)}`);
    try {
      await writeSnapshotFile(snapshot, captured.main.bytes);
      if (captured.wal.exists) await writeSnapshotFile(`${snapshot}-wal`, captured.wal.bytes);
      if (captured.shm.exists) await writeSnapshotFile(`${snapshot}-shm`, captured.shm.bytes);
      const finalSource = await captureDatabaseSet(database);
      if (!sameDatabaseSet(captured, finalSource)) {
        await rm(directory, { recursive: true, force: true });
        continue;
      }
      return { directory, snapshot, sourceState: captured };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  throw Object.assign(new Error(`Unable to obtain a stable SQLite main/WAL/SHM snapshot after ${attempts} attempts`), {
    snapshotCode: "database_snapshot_unstable",
  });
}
