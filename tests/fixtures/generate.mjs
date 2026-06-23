import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildTruth, accumulate, ACCOUNTS } from './lib/truth.mjs';
import { renderAccount } from './lib/render.mjs';
import { makeRng } from './lib/prng.mjs';
import { FORMAT_PROFILES } from './lib/formats.mjs';

const SEED = 20250621;

const FILE_NAMES = {
  business_checking: 'chase_business_checking_2025.csv',
  savings: 'ally_savings_activity.csv',
  business_credit_card: 'amex_business_2025.xlsx',
  personal_credit_card: 'visa_personal_export.csv',
};

// The matrix of datasets main() emits. Each is regenerated deterministically.
const MATRIX = [
  { dataset: 'real-estate-2025', formatProfile: 'default', seed: SEED },
  { dataset: 'real-estate-2025-fmtA', formatProfile: 'stress-a', seed: SEED },
  { dataset: 'real-estate-2025-fmtB', formatProfile: 'stress-b', seed: SEED },
  { dataset: 'real-estate-2025-s2', formatProfile: 'default', seed: SEED + 1000 },
  { dataset: 'real-estate-2025-s3', formatProfile: 'default', seed: SEED + 2000 },
];

export function generate({ dataset = 'real-estate-2025', industry = 'real_estate', formatProfile = 'default', seed = SEED } = {}) {
  const profile = FORMAT_PROFILES[formatProfile];
  if (!profile) throw new Error(`unknown formatProfile ${formatProfile}`);
  const truth = buildTruth(seed);
  const gt = accumulate(truth);

  const files = ACCOUNTS.map((acct, i) => {
    const { format, content } = renderAccount(acct, truth, makeRng(seed + i + 1), profile);
    return { name: FILE_NAMES[acct], format, content, account: acct };
  });

  const accounts = ACCOUNTS.map((acct) => ({
    name: acct,
    file: FILE_NAMES[acct],
    format: FILE_NAMES[acct].endsWith('.xlsx') ? 'xlsx' : 'csv',
    row_count: gt._accountRowCounts[acct],
  }));
  const total_rows = accounts.reduce((s, a) => s + a.row_count, 0);

  const { _accountRowCounts, ...gtPublic } = gt;
  const groundTruth = {
    dataset,
    industry,
    tax_year: 2025,
    generator: { seed, formatProfile, script: 'generate.mjs', deterministic: true },
    accounts,
    total_rows,
    ...gtPublic,
  };

  return { files, groundTruth };
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const entry of MATRIX) {
    const outDir = join(here, 'data', entry.dataset);
    mkdirSync(outDir, { recursive: true });
    const { files, groundTruth } = generate(entry);
    for (const f of files) writeFileSync(join(outDir, f.name), f.content);
    writeFileSync(join(outDir, 'ground-truth.json'), JSON.stringify(groundTruth, null, 2) + '\n');
    console.log(`Wrote ${entry.dataset}: total_rows=${groundTruth.total_rows} income=${groundTruth.income.commission_inflow_total} expense_net=${groundTruth.expense_total_net}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
