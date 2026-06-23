import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { generate } from '../fixtures/generate.mjs';
import { FORMAT_PROFILES } from '../fixtures/lib/formats.mjs';
import { createBookkeepingStore, listTransactions } from '../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs';

const execFileAsync = promisify(execFile);
const scripts = (name) => join(process.cwd(), 'skills', 'agentic-bookkeeping', 'scripts', name);
const KIND = {
  business_checking: 'bank', savings: 'bank',
  business_credit_card: 'cards', personal_credit_card: 'cards',
};

// Build a temp tax-project from an in-memory generated dataset, run the pipeline
// through import-structured, and return the per-account/direction cents map.
async function ingest(t, { formatProfile, seed }) {
  const { files } = generate({ formatProfile, seed });
  const project = await mkdtemp(join(tmpdir(), `uat-fmt-${formatProfile}-`));
  t.after(() => rm(project, { recursive: true, force: true }));
  await execFileAsync('node', [scripts('init-project.mjs'), '--project', project, '--tax-year', '2025']);
  for (const f of files) {
    const rel = join('sources', KIND[f.account], f.name);
    const abs = join(project, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, f.content);
  }
  const mappings = files.map((f) => ({
    source: `sources/${KIND[f.account]}/${f.name}`,
    ...FORMAT_PROFILES[formatProfile][f.account].mapping,
  }));
  await execFileAsync('node', [scripts('scan-sources.mjs'), '--project', project]);
  await execFileAsync('node', [scripts('generate-adaptation-tasks.mjs'), '--project', project]);
  await writeFile(join(project, 'work', 'source_mappings.jsonl'), mappings.map((m) => JSON.stringify(m)).join('\n') + '\n');
  await execFileAsync('node', [scripts('adapt-sources.mjs'), '--project', project, '--tax-year', '2025']);
  await execFileAsync('node', [scripts('import-structured.mjs'), '--project', project]);

  const db = createBookkeepingStore(join(project, 'work', 'bookkeeping.sqlite'));
  t.after(() => db.close());
  const totals = {};
  for (const r of listTransactions(db)) {
    const key = `${r.account}|${r.direction}`;
    totals[key] = (totals[key] ?? 0) + Math.round(Math.abs(r.amount) * 100);
  }
  return totals;
}

test('format profiles ingest to identical ledger totals (same seed)', async (t) => {
  const baseline = await ingest(t, { formatProfile: 'default', seed: 20250621 });
  assert.equal(baseline['business_checking|inflow'], 12025256);
  assert.equal(baseline['business_credit_card|outflow'], 2996283);
  for (const profile of ['stress-a', 'stress-b']) {
    const totals = await ingest(t, { formatProfile: profile, seed: 20250621 });
    assert.deepEqual(totals, baseline, `${profile} must tie to the same ledger totals`);
  }
});

test('a different seed ingests successfully (values differ)', async (t) => {
  const base = await ingest(t, { formatProfile: 'default', seed: 20250621 });
  const s2 = await ingest(t, { formatProfile: 'default', seed: 20250621 + 1000 });
  assert.ok(Object.keys(s2).length > 0, 's2 produced ledger rows');
  assert.notDeepEqual(s2, base, 's2 totals should differ from baseline');
});
