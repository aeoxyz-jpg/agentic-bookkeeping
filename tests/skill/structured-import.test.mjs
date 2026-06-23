import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { SpreadsheetFile, Workbook } from "../../skills/agentic-bookkeeping/scripts/lib/xlsx.mjs";
import {
  importStructuredSources,
  isoDate,
} from "../../skills/agentic-bookkeeping/scripts/lib/structured-importer.mjs";
import {
  createBookkeepingStore,
  listAuditEvents,
  listReviewItems,
  listSourceDocuments,
  listTransactions,
} from "../../skills/agentic-bookkeeping/scripts/lib/sqlite-store.mjs";
import {
  GROUNDING_RULES,
  groundingForCategory,
} from "../../skills/agentic-bookkeeping/scripts/lib/irs-grounding.mjs";

const execFileAsync = promisify(execFile);
const importCli = join(
  process.cwd(),
  "skills",
  "agentic-bookkeeping",
  "scripts",
  "import-structured.mjs"
);
const sourceDirectories = [
  "bank",
  "cards",
  "income",
  "tax_forms",
  "receipts",
  "mileage",
  "home_office",
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function makeProject(t, taxYear, files) {
  const project = await mkdtemp(join(tmpdir(), `structured-import-${taxYear}-`));
  t.after(() => rm(project, { recursive: true, force: true }));

  await mkdir(join(project, "profile"), { recursive: true });
  await mkdir(join(project, "work"), { recursive: true });
  for (const directory of sourceDirectories) {
    await mkdir(join(project, "sources", directory), { recursive: true });
  }
  await writeFile(
    join(project, "profile", "business-profile.json"),
    `${JSON.stringify({ taxYear, status: "complete" }, null, 2)}\n`
  );

  const sources = [];
  for (const file of files) {
    const path = join(project, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.bytes);
    sources.push({
      path: file.path,
      hash: file.hash ?? sha256(file.bytes),
      size: file.bytes.length,
      ext: file.ext ?? `.${basename(file.path).split(".").at(-1).toLowerCase()}`,
      numericEligible: file.numericEligible ?? true,
    });
  }

  await writeFile(
    join(project, "work", "source_inventory.json"),
    `${JSON.stringify({ generatedAt: new Date().toISOString(), sources }, null, 2)}\n`
  );
  return project;
}

function csvRow({
  date = "2025-02-18",
  postDate = date,
  amount = "125.50",
  payee = "Google Ads",
  account = "Business Checking",
  memo = "Campaign",
  category = "Advertising",
  businessUsePct = "100",
  receiptStatus = "Needs receipt",
  direction = "outflow",
} = {}) {
  return [
    "date,post_date,amount,payee,account,memo,category,business_use_pct,receipt_status,direction",
    [date, postDate, amount, payee, account, memo, category, businessUsePct, receiptStatus, direction]
      .map((value) => JSON.stringify(String(value)))
      .join(","),
    "",
  ].join("\n");
}

async function xlsxBytes(rows) {
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add("Transactions");
  sheet.getRange(`A1:J${rows.length + 1}`).values = [
    [
      "date",
      "post_date",
      "amount",
      "payee",
      "account",
      "memo",
      "category",
      "business_use_pct",
      "receipt_status",
      "direction",
    ],
    ...rows,
  ];
  const blob = await SpreadsheetFile.exportXlsx(workbook);
  return Buffer.from(blob.data);
}

async function xlsxWithSheetCount(count) {
  const workbook = Workbook.create();
  for (let index = 0; index < count; index += 1) {
    const sheet = workbook.worksheets.add(`Sheet${index + 1}`);
    sheet.getRange("A1:E2").values = [
      ["date", "amount", "payee", "account", "direction"],
      ["2025-02-18", 10, "Vendor", "Checking", "outflow"],
    ];
  }
  const blob = await SpreadsheetFile.exportXlsx(workbook);
  return Buffer.from(blob.data);
}

function withCentralDirectoryUncompressedSize(bytes, size) {
  const copy = Buffer.from(bytes);
  const signature = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const offset = copy.indexOf(signature);
  assert.notEqual(offset, -1, "XLSX fixture must contain a ZIP central directory");
  copy.writeUInt32LE(size, offset + 24);
  return copy;
}

function withZipEntryCount(bytes, count) {
  const copy = Buffer.from(bytes);
  const signature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const offset = copy.lastIndexOf(signature);
  assert.notEqual(offset, -1, "XLSX fixture must contain a ZIP end record");
  copy.writeUInt16LE(count, offset + 8);
  copy.writeUInt16LE(count, offset + 10);
  return copy;
}

test("isoDate converts Date, Excel serials, numeric strings, and ISO datetimes", () => {
  assert.equal(isoDate(new Date("2025-02-18T15:30:00Z")), "2025-02-18");
  assert.equal(isoDate(45706), "2025-02-18");
  assert.equal(isoDate("45706"), "2025-02-18");
  assert.equal(isoDate("2025-02-18T15:30:00Z"), "2025-02-18");
  assert.equal(isoDate("not-a-date"), "not-a-date");
});

test("2024 and 2025 CSV/XLSX imports coexist with grounded, audited source facts", async (t) => {
  const project2024 = await makeProject(t, 2024, [
    {
      path: "sources/bank/activity.csv",
      bytes: Buffer.from(csvRow({ date: "2024-02-18", postDate: "2024-02-19" })),
    },
  ]);
  const workbook = await xlsxBytes([
    [45706, "2025-02-19", 125.5, "Google Ads", "Business Checking", "Campaign", "Advertising", 100, "Needs receipt", "outflow"],
  ]);
  const project2025 = await makeProject(t, 2025, [
    { path: "sources/cards/activity.xlsx", bytes: workbook },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project: project2024 });
    await importStructuredSources(db, { project: project2025, taxYear: 2025 });

    const sources = listSourceDocuments(db);
    const transactions = listTransactions(db);
    assert.deepEqual(sources.map((source) => source.tax_year), [2024, 2025]);
    assert.equal(new Set(transactions.map((row) => row.tx_id)).size, 2);
    assert.match(transactions[0].tx_id, /^tx_2024_/);
    assert.match(transactions[1].tx_id, /^tx_2025_/);
    assert.equal(transactions[1].transaction_date, "2025-02-18");
    assert.equal(transactions[1].amount, 125.5);
    assert.equal(transactions[1].account, "Business Checking");
    assert.match(transactions[1].source_location, /sources\/cards\/activity\.xlsx#row=2$/);
    assert.ok(transactions.every((row) => row.grounding_id));

    const groundingIds = new Set(
      db.prepare("SELECT grounding_id FROM grounding_rules").all().map((row) => row.grounding_id)
    );
    assert.ok(transactions.every((row) => groundingIds.has(row.grounding_id)));
    const hashes = new Set(sources.map((source) => source.hash));
    assert.ok(listAuditEvents(db).every((event) => hashes.has(event.source_hashes)));
  } finally {
    db.close();
  }
});

test("grounding selects exact annual year, then generic, with latest annual backward compatibility", () => {
  assert.equal(groundingForCategory("Advertising", 2024).groundingId, "irs_2024_schedule_c_instructions");
  assert.equal(groundingForCategory("Accounting software", 2024).groundingId, "irs_2024_pub_334");
  assert.equal(groundingForCategory("Business meals", 2024).groundingId, "irs_2024_pub_463");
  assert.equal(groundingForCategory("Home office", 2024).groundingId, "irs_2024_pub_587");
  assert.equal(groundingForCategory("Personal", 2024).groundingId, "irs_recordkeeping_page");
  assert.equal(groundingForCategory("Personal", 2024).taxYear, 0);
  assert.equal(groundingForCategory("Advertising").groundingId, "irs_2025_schedule_c_instructions");
  assert.ok(GROUNDING_RULES.filter((rule) => rule.taxYear === 2024).length >= 4);
});

test("2024 imports never reference 2025 annual grounding", async (t) => {
  const project = await makeProject(t, 2024, [
    {
      path: "sources/cards/annual.csv",
      bytes: Buffer.from(csvRow({ date: "2024-03-01", postDate: "2024-03-02" })),
    },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const groundingId = listTransactions(db)[0].grounding_id;
    assert.equal(groundingId, "irs_2024_schedule_c_instructions");
    assert.doesNotMatch(groundingId, /2025/);
  } finally {
    db.close();
  }
});

test("transaction and post dates must remain inside the selected tax year", async (t) => {
  for (const [name, options, expected] of [
    ["transaction", { date: "2024-12-31", postDate: "2025-01-01" }, /transaction_date.*outside tax year 2025/i],
    ["post", { date: "2025-12-31", postDate: "2026-02-01" }, /post_date.*outside tax year 2025/i],
  ]) {
    await t.test(name, async (t) => {
      const project = await makeProject(t, 2025, [
        { path: `sources/bank/${name}.csv`, bytes: Buffer.from(csvRow(options)) },
      ]);
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(importStructuredSources(db, { project }), expected);
        assert.equal(listTransactions(db).length, 0);
      } finally {
        db.close();
      }
    });
  }
});

test("direction is explicit, canonical, aliasable, and never inferred from amount", async (t) => {
  const project = await makeProject(t, 2025, [
    {
      path: "sources/bank/inflow.csv",
      bytes: Buffer.from(csvRow({ amount: "-10.25", direction: "inflow", receiptStatus: "" })),
    },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const row = listTransactions(db)[0];
    assert.equal(row.amount, -10.25);
    assert.equal(row.direction, "inflow");
  } finally {
    db.close();
  }

  for (const [name, header, value, expected] of [
    ["missing", "", "", /missing required transaction header.*direction/i],
    ["invalid", ",direction", ",credit", /invalid direction/i],
  ]) {
    await t.test(name, async (t) => {
      const bytes = Buffer.from(
        `date,amount,payee,account,category,business_use_pct${header}\n` +
        `2025-02-18,10,Vendor,Checking,Advertising,100${value}\n`
      );
      const invalidProject = await makeProject(t, 2025, [
        { path: `sources/bank/${name}.csv`, bytes },
      ]);
      const invalidDb = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(importStructuredSources(invalidDb, { project: invalidProject }), expected);
      } finally {
        invalidDb.close();
      }
    });
  }

  const aliasBytes = Buffer.from(
    "date,amount,payee,account,category,business_use_pct,flow\n" +
    "2025-02-18,10,Vendor,Checking,Advertising,100,outflow\n"
  );
  const aliasProject = await makeProject(t, 2025, [
    { path: "sources/bank/alias.csv", bytes: aliasBytes },
  ]);
  const aliasDb = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(aliasDb, { project: aliasProject });
    assert.equal(listTransactions(aliasDb)[0].direction, "outflow");
  } finally {
    aliasDb.close();
  }
});

test("inflows are never staged as deductible expenses", async (t) => {
  const project = await makeProject(t, 2025, [
    {
      path: "sources/income/deposit.csv",
      bytes: Buffer.from(csvRow({
        amount: "500",
        direction: "inflow",
        category: "Advertising",
        businessUsePct: "100",
        receiptStatus: "",
      })),
    },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const transaction = listTransactions(db)[0];
    assert.equal(transaction.direction, "inflow");
    assert.equal(transaction.business_use_pct, 0);
    assert.equal(transaction.deductible_staging_amount, 0);
    assert.equal(transaction.personal_amount, 0);
    assert.equal(
      transaction.deductible_staging_amount + transaction.personal_amount,
      0,
      "unresolved inflow cannot affect either expense allocation total"
    );
    assert.equal(transaction.review_status, "Needs review");
    assert.match(transaction.review_reason, /income|refund|transfer/i);
    assert.match(listReviewItems(db)[0].question, /income|refund|transfer/i);
  } finally {
    db.close();
  }
});

test("Unicode payees retain letters and digits and transaction IDs are source-scoped", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/one.csv", bytes: Buffer.from(csvRow({ payee: "Café 42 東京" })) },
    { path: "sources/cards/two.csv", bytes: Buffer.from(csvRow({ payee: "Café 42 東京" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const rows = listTransactions(db);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.normalized_payee === "CAFÉ 42 東京"));
    assert.equal(new Set(rows.map((row) => row.tx_id)).size, 2);
    assert.ok(rows.every((row) => /^tx_2025_src_2025_cards_(one|two)_/.test(row.tx_id)));
  } finally {
    db.close();
  }
});

test("source IDs include a digest of the normalized full path including extension", async (t) => {
  const paths = ["sources/cards/東京.csv", "sources/cards/京東.csv"];
  const project = await makeProject(t, 2025, paths.map((path, index) => ({
    path,
    bytes: Buffer.from(csvRow({ payee: `Vendor ${index + 1}` })),
  })));
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const sources = listSourceDocuments(db);
    assert.equal(sources.length, 2);
    assert.equal(new Set(sources.map((source) => source.source_id)).size, 2);
    for (const path of paths) {
      const digest = sha256(Buffer.from(path.normalize("NFC"))).slice(0, 12);
      assert.match(
        sources.find((source) => source.platform === path).source_id,
        new RegExp(`${digest}$`)
      );
    }
  } finally {
    db.close();
  }
});

test("transaction IDs include worksheet and row source-location identity", async (t) => {
  const workbook = Workbook.create();
  for (const name of ["North", "South"]) {
    const sheet = workbook.worksheets.add(name);
    sheet.getRange("A1:E2").values = [
      ["date", "amount", "payee", "account", "direction"],
      ["2025-02-18", 10, "Vendor", "Checking", "outflow"],
    ];
  }
  const blob = await SpreadsheetFile.exportXlsx(workbook);
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/regions.xlsx", bytes: Buffer.from(blob.data) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const transactions = listTransactions(db);
    assert.equal(transactions.length, 2);
    assert.equal(new Set(transactions.map((row) => row.tx_id)).size, 2);
    assert.ok(transactions.every((row) => /sheet=(North|South)/.test(row.source_location)));
  } finally {
    db.close();
  }
});

test("duplicate inventory paths fail closed while distinct source paths remain unique", async (t) => {
  await t.test("duplicate normalized path", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/a.csv", bytes: Buffer.from(csvRow()) },
    ]);
    const inventoryPath = join(project, "work", "source_inventory.json");
    const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
    inventory.sources.push({ ...inventory.sources[0], path: "sources\\bank\\a.csv" });
    await writeFile(inventoryPath, JSON.stringify(inventory));
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /duplicate inventory path/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("same stem with different extensions", async (t) => {
    const workbook = await xlsxBytes([
      ["2025-02-18", "2025-02-18", 10, "Vendor", "Checking", "", "Advertising", 100, "", "outflow"],
    ]);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/a.csv", bytes: Buffer.from(csvRow()) },
      { path: "sources/cards/a.xlsx", bytes: workbook },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await importStructuredSources(db, { project });
      assert.equal(listSourceDocuments(db).length, 2);
      assert.equal(new Set(listSourceDocuments(db).map((source) => source.source_id)).size, 2);
    } finally {
      db.close();
    }
  });

  for (const [name, files] of [
    ["empty", []],
    ["no eligible", [{ path: "sources/bank/ignored.csv", bytes: Buffer.from(csvRow()), numericEligible: false }]],
  ]) {
    await t.test(name, async (t) => {
      const project = await makeProject(t, 2025, files);
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(importStructuredSources(db, { project }), /at least one eligible structured source/i);
        assert.equal(listSourceDocuments(db).length, 0);
      } finally {
        db.close();
      }
    });
  }
});

test("rerun preserves resolved review state and receipt-only review reasons", async (t) => {
  const bytes = Buffer.from(csvRow());
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/card.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const transaction = listTransactions(db)[0];
    assert.equal(transaction.review_status, "Needs review");
    assert.match(transaction.review_reason, /receipt/i);

    const review = listReviewItems(db)[0];
    assert.ok(review.reason.trim());
    db.prepare(`UPDATE review_items
      SET status = 'dispositioned', resolution = 'Receipt attached',
          resolved_by = 'user', resolved_at = '2026-06-17T12:00:00Z'
      WHERE review_id = ?`).run(review.review_id);

    await importStructuredSources(db, { project });
    const preserved = listReviewItems(db)[0];
    assert.equal(preserved.status, "dispositioned");
    assert.equal(preserved.resolution, "Receipt attached");
    assert.equal(preserved.resolved_by, "user");
  } finally {
    db.close();
  }
});

test("rerun preserves an existing expense classification byte-for-byte", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/classification.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const txId = listTransactions(db)[0].tx_id;
    db.prepare(`UPDATE expense_classifications SET
      prelim_category = 'Accepted custom category',
      schedule_c_line_staging = 'Accepted line',
      business_use_pct = 37,
      deductible_staging_amount = 46.44,
      personal_amount = 79.06,
      rule_id = 'accepted_rule',
      grounding_id = 'irs_recordkeeping_page',
      confidence = 1,
      review_status = 'Accepted',
      review_reason = 'Human accepted'
      WHERE tx_id = ?`).run(txId);
    const before = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get(txId);

    await importStructuredSources(db, { project });

    const after = db.prepare("SELECT * FROM expense_classifications WHERE tx_id = ?").get(txId);
    assert.deepEqual(after, before);
  } finally {
    db.close();
  }
});

test("rerun preserves existing source and ledger annotations byte-for-byte", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/annotated.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const sourceId = listSourceDocuments(db)[0].source_id;
    const txId = listTransactions(db)[0].tx_id;
    db.prepare(`UPDATE source_documents SET
      imported_at = '2001-02-03 04:05:06', extraction_status = 'annotated',
      page_count = 7, version = 9 WHERE source_id = ?`).run(sourceId);
    db.prepare(`UPDATE ledger_transactions SET
      duplicate_group_id = 'accepted-group', extraction_confidence = 0.42
      WHERE tx_id = ?`).run(txId);
    const sourceBefore = db.prepare("SELECT * FROM source_documents WHERE source_id = ?").get(sourceId);
    const txBefore = db.prepare("SELECT * FROM ledger_transactions WHERE tx_id = ?").get(txId);

    await importStructuredSources(db, { project });

    assert.deepEqual(
      db.prepare("SELECT * FROM source_documents WHERE source_id = ?").get(sourceId),
      sourceBefore
    );
    assert.deepEqual(
      db.prepare("SELECT * FROM ledger_transactions WHERE tx_id = ?").get(txId),
      txBefore
    );
  } finally {
    db.close();
  }
});

test("rerun rejects direction drift in immutable ledger source facts", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/direction-drift.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const txId = listTransactions(db)[0].tx_id;
    db.prepare("UPDATE ledger_transactions SET direction = 'inflow' WHERE tx_id = ?").run(txId);
    await assert.rejects(
      importStructuredSources(db, { project }),
      /duplicate transaction ID.*different source facts/i
    );
    assert.equal(db.prepare("SELECT direction FROM ledger_transactions WHERE tx_id = ?").get(txId).direction, "inflow");
  } finally {
    db.close();
  }
});

test("CSV rejects malformed UTF-8 with source context before mutation", async (t) => {
  const validPrefix = Buffer.from(
    "date,amount,payee,account,direction\n2025-02-18,10,Vendor,Checking,outflow\n"
  );
  const bytes = Buffer.concat([validPrefix, Buffer.from([0xc3, 0x28])]);
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/malformed-utf8.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project }),
      /malformed UTF-8.*sources\/bank\/malformed-utf8\.csv/i
    );
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
  } finally {
    db.close();
  }
});

test("structured audit events are immutable and conflicting IDs fail closed", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/audit.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const event = listAuditEvents(db)[0];
    db.prepare("UPDATE audit_events SET timestamp = ? WHERE event_id = ?")
      .run("2001-02-03T04:05:06Z", event.event_id);
    const immutable = db.prepare("SELECT * FROM audit_events WHERE event_id = ?").get(event.event_id);

    await importStructuredSources(db, { project });
    assert.deepEqual(
      db.prepare("SELECT * FROM audit_events WHERE event_id = ?").get(event.event_id),
      immutable
    );

    db.prepare("UPDATE audit_events SET reason = 'conflicting content' WHERE event_id = ?")
      .run(event.event_id);
    await assert.rejects(
      importStructuredSources(db, { project }),
      /conflicting audit event.*audit_structured_import/i
    );
    assert.equal(
      db.prepare("SELECT reason FROM audit_events WHERE event_id = ?").get(event.event_id).reason,
      "conflicting content"
    );
  } finally {
    db.close();
  }
});

test("amount requires explicit bounded decimal currency while explicit zero is valid", async (t) => {
  const invalidAmounts = [
    ["blank", ""],
    ["exponent", "1e3"],
    ["nan", "NaN"],
    ["infinity", "Infinity"],
    ["precision", "1.234"],
    ["bound", "1000000000.01"],
  ];
  for (const [name, amount] of invalidAmounts) {
    await t.test(name, async (t) => {
      const project = await makeProject(t, 2025, [
        { path: `sources/bank/${name}.csv`, bytes: Buffer.from(csvRow({ amount })) },
      ]);
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(importStructuredSources(db, { project }), /invalid amount|missing required.*amount/i);
        assert.equal(listSourceDocuments(db).length, 0);
        assert.equal(listTransactions(db).length, 0);
      } finally {
        db.close();
      }
    });
  }

  const zeroProject = await makeProject(t, 2025, [
    { path: "sources/bank/zero.csv", bytes: Buffer.from(csvRow({ amount: "0" })) },
  ]);
  const zeroDb = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(zeroDb, { project: zeroProject });
    assert.equal(listTransactions(zeroDb)[0].amount, 0);
  } finally {
    zeroDb.close();
  }
});

test("missing classification facts use fail-closed staging without claiming a deduction", async (t) => {
  const bytes = Buffer.from([
    "date,amount,payee,account,memo,direction",
    '2025-04-10,240,"Unclassified Vendor","Business Checking","Source has no classification facts",outflow',
    "",
  ].join("\n"));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/unclassified.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const transaction = listTransactions(db)[0];
    assert.equal(transaction.prelim_category, "Other / CPA classify");
    assert.equal(transaction.business_use_pct, 0, "0 is the schema's fail-closed staging value");
    assert.equal(transaction.deductible_staging_amount, 0);
    assert.equal(transaction.review_status, "Needs review");
    assert.match(transaction.review_reason, /category is missing.*system staging state/i);
    assert.match(transaction.review_reason, /business-use percentage is unknown/i);
    assert.match(listReviewItems(db)[0].reason, /business-use percentage is unknown/i);
  } finally {
    db.close();
  }
});

test("IDs use complete source shape and normalized stable payee while reruns keep row counts", async (t) => {
  const bytes = Buffer.from(csvRow({ payee: "Store #123" }));
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/monthly/activity.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const source = listSourceDocuments(db)[0];
    const transaction = listTransactions(db)[0];
    const sourceDigest = sha256(Buffer.from("sources/cards/monthly/activity.csv")).slice(0, 12);
    const locationDigest = sha256(
      Buffer.from("sources/cards/monthly/activity.csv#row=2")
    ).slice(0, 12);
    assert.equal(source.source_id, `src_2025_cards_monthly_activity_${sourceDigest}`);
    assert.equal(transaction.normalized_payee, "STORE 123");
    assert.equal(
      transaction.tx_id,
      `tx_2025_${source.source_id}_business_checking_2025_02_18_store_123_2_${locationDigest}`
    );

    const tables = [
      "source_documents",
      "ledger_transactions",
      "expense_classifications",
      "review_items",
      "audit_events",
      "grounding_rules",
    ];
    const before = Object.fromEntries(
      tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count])
    );
    await importStructuredSources(db, { project });
    const after = Object.fromEntries(
      tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count])
    );
    assert.deepEqual(after, before);
  } finally {
    db.close();
  }
});

test("payees that normalize to empty are rejected without mutation", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/empty-payee.csv", bytes: Buffer.from(csvRow({ payee: "###" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project }),
      /payee.*normalizes to empty/i
    );
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
  } finally {
    db.close();
  }
});

test("explicit valid taxYear works without a profile and still rejects profile mismatches", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
  ]);
  await rm(join(project, "profile", "business-profile.json"));
  const noProfileDb = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(noProfileDb, { project }),
      /valid business-profile\.json is required/i
    );
  } finally {
    noProfileDb.close();
  }
  const db = createBookkeepingStore(":memory:");
  try {
    const summary = await importStructuredSources(db, { project, taxYear: 2025 });
    assert.equal(summary.taxYear, 2025);
  } finally {
    db.close();
  }

  await writeFile(
    join(project, "profile", "business-profile.json"),
    `${JSON.stringify({ taxYear: 2024 })}\n`
  );
  const mismatchDb = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(mismatchDb, { project, taxYear: 2025 }),
      /does not match business profile tax year 2024/i
    );
  } finally {
    mismatchDb.close();
  }
});

test("XLSX parser consumes the verified FileBlob bytes without reopening the source path", async () => {
  const importer = await readFile(
    join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "lib", "structured-importer.mjs"),
    "utf8"
  );
  assert.match(importer, /new FileBlob\(source\.bytes,/);
  assert.doesNotMatch(importer, /FileBlob\.load\(source\.sourcePath\)/);
});

test("XLSX dimensions are bounded before worksheet values are materialized", async () => {
  const importer = await readFile(
    join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "lib", "structured-importer.mjs"),
    "utf8"
  );
  const loopStart = importer.indexOf("for (const sheet of workbook.worksheets.items)");
  const loopEnd = importer.indexOf("if (matchingSheets.length === 0)", loopStart);
  const worksheetLoop = importer.slice(loopStart, loopEnd);
  const rowCountCheck = worksheetLoop.indexOf("usedRange.rowCount");
  const columnCountCheck = worksheetLoop.indexOf("usedRange.columnCount");
  const valuesRead = worksheetLoop.indexOf("usedRange.values");
  assert.ok(loopStart >= 0 && loopEnd > loopStart, "worksheet loop must be present");
  assert.ok(rowCountCheck >= 0, "worksheet rowCount must be inspected");
  assert.ok(columnCountCheck >= 0, "worksheet columnCount must be inspected");
  assert.ok(valuesRead > rowCountCheck, "row limit must be checked before values access");
  assert.ok(valuesRead > columnCountCheck, "column limit must be checked before values access");
});

test("source reader uses no-follow file handles with pre/post identity checks", async () => {
  const importer = await readFile(
    join(process.cwd(), "skills", "agentic-bookkeeping", "scripts", "lib", "structured-importer.mjs"),
    "utf8"
  );
  assert.match(importer, /O_NOFOLLOW/);
  assert.match(importer, /await open\(sourcePath,/);
  assert.match(importer, /handle\.stat\(\)/);
  assert.match(importer, /handle\.readFile\(\)/);
  assert.match(importer, /Source path changed|source path changed/i);
  assert.match(importer, /ancestor/i);
  assert.match(importer, /canonical parent/i);
});

test("source reader rejects a static intermediate directory symlink", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/monthly/activity.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const monthly = join(project, "sources", "cards", "monthly");
  const target = join(project, "sources", "cards", "monthly-target");
  await rename(monthly, target);
  await symlink(target, monthly, "dir");
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project }),
      /source ancestor.*symbolic link.*monthly/i
    );
    assert.equal(listSourceDocuments(db).length, 0);
  } finally {
    db.close();
  }
});

test("nested transaction success preserves caller ownership until caller rollback", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/nested.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    db.exec("CREATE TABLE caller_rows (value TEXT NOT NULL)");
    db.exec("BEGIN");
    db.prepare("INSERT INTO caller_rows VALUES (?)").run("caller-owned");

    await importStructuredSources(db, { project });

    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM caller_rows").get().count, 1);
    assert.equal(listSourceDocuments(db).length, 1);
    db.exec("ROLLBACK");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM caller_rows").get().count, 0);
    assert.equal(listSourceDocuments(db).length, 0);
  } finally {
    db.close();
  }
});

test("nested transaction failure rolls back importer work but preserves caller rows", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/nested-failure.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    db.exec("CREATE TABLE caller_rows (value TEXT NOT NULL)");
    await importStructuredSources(db, { project });
    const eventId = listAuditEvents(db)[0].event_id;
    db.prepare("UPDATE audit_events SET reason = 'conflict' WHERE event_id = ?").run(eventId);
    db.exec("BEGIN");
    db.prepare("INSERT INTO caller_rows VALUES (?)").run("caller-owned");

    await assert.rejects(
      importStructuredSources(db, { project }),
      /conflicting audit event/i
    );

    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM caller_rows").get().count, 1);
    assert.equal(db.prepare("SELECT reason FROM audit_events WHERE event_id = ?").get(eventId).reason, "conflict");
    db.exec("ROLLBACK");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM caller_rows").get().count, 0);
  } finally {
    db.close();
  }
});

test("hash mismatch rolls back all files without accepted partial mutation", async (t) => {
  const valid = Buffer.from(csvRow({ payee: "Valid First" }));
  const changed = Buffer.from(csvRow({ payee: "Changed After Scan" }));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/a.csv", bytes: valid },
    {
      path: "sources/cards/b.csv",
      bytes: changed,
      hash: sha256(Buffer.from(csvRow({ payee: "Original Before Scan" }))),
    },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project }),
      /SHA-256 mismatch.*sources\/cards\/b\.csv/i
    );
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
    assert.equal(listAuditEvents(db).length, 0);
  } finally {
    db.close();
  }
});

test("invalid amount fails clearly without mutation", async (t) => {
  const bytes = Buffer.from([
    "date,amount,payee,account,category,business_use_pct,direction",
    "2025-02-18,not-money,Vendor,Business Checking,Advertising,100,outflow",
    "",
  ].join("\n"));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/invalid-amount.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(importStructuredSources(db, { project }), /invalid amount/i);
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
  } finally {
    db.close();
  }
});

test("invalid date fails clearly without mutation", async (t) => {
  const bytes = Buffer.from([
    "date,amount,payee,account,category,business_use_pct,direction",
    "2025-02-30,10,Vendor,Business Checking,Advertising,100,outflow",
    "",
  ].join("\n"));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/invalid-date.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(importStructuredSources(db, { project }), /invalid date/i);
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
  } finally {
    db.close();
  }
});

test("numericEligible false records are excluded while eligible unsupported extensions are rejected", async (t) => {
  const valid = Buffer.from(csvRow({ payee: "Included" }));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/included.csv", bytes: valid },
    {
      path: "sources/cards/excluded.csv",
      bytes: Buffer.from("this is deliberately not parseable CSV"),
      numericEligible: false,
    },
    {
      path: "sources/bank/excluded.txt",
      bytes: Buffer.from("not a structured source"),
      numericEligible: false,
    },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    const summary = await importStructuredSources(db, { project });
    assert.equal(summary.sourceCount, 1);
    assert.equal(summary.transactionCount, 1);
    assert.equal(listTransactions(db)[0].payee, "Included");
  } finally {
    db.close();
  }

  const rejected = await makeProject(t, 2025, [
    {
      path: "sources/bank/smuggled.txt",
      bytes: Buffer.from(csvRow()),
      numericEligible: true,
    },
  ]);
  const rejectedDb = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(rejectedDb, { project: rejected }),
      /not an allowed structured source.*smuggled\.txt/i
    );
    assert.equal(listSourceDocuments(rejectedDb).length, 0);
  } finally {
    rejectedDb.close();
  }
});

test("CSV parser preserves quoted commas, escaped quotes, and embedded newlines", async (t) => {
  const bytes = Buffer.from([
    "date,amount,payee,account,memo,category,business_use_pct,direction",
    '2025-01-01,10,"Acme, Inc",Checking,"comma payee",Advertising,100,outflow',
    '2025-01-02,20,"Alice ""Consulting""",Checking,"escaped quote",Advertising,100,outflow',
    '2025-01-03,30,Newline Co,Checking,"line one',
    'line two",Advertising,100,outflow',
    "",
  ].join("\n"));
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/quoted.csv", bytes },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project });
    const transactions = listTransactions(db);
    assert.deepEqual(transactions.map((row) => row.payee), [
      "Acme, Inc",
      'Alice "Consulting"',
      "Newline Co",
    ]);
    assert.equal(transactions[2].memo, "line one\nline two");
  } finally {
    db.close();
  }
});

test("CSV data rows must exactly match header width without partial mutation", async (t) => {
  const cases = [
    [
      "too-many",
      "date,amount,payee,account,category,business_use_pct,direction",
      "2025-02-18,10,Vendor,Checking,Advertising,100,outflow,unexpected",
      7,
      8,
    ],
    [
      "too-few",
      "date,amount,payee,account,category,business_use_pct,direction",
      "2025-02-18,10,Vendor,Checking,Advertising,100",
      7,
      6,
    ],
  ];

  for (const [name, headers, row, expected, received] of cases) {
    await t.test(name, async (t) => {
      const project = await makeProject(t, 2025, [
        {
          path: `sources/bank/${name}.csv`,
          bytes: Buffer.from(`${headers}\n${row}\n`),
        },
      ]);
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(
          importStructuredSources(db, { project }),
          new RegExp(
            `sources/bank/${name}\\.csv.*row 2.*expected ${expected}.*received ${received}`,
            "i"
          )
        );
        assert.equal(listSourceDocuments(db).length, 0);
        assert.equal(listTransactions(db).length, 0);
        assert.equal(listAuditEvents(db).length, 0);
      } finally {
        db.close();
      }
    });
  }
});

test("CSV parser rejects malformed quote states without temp files or partial mutation", async (t) => {
  const cases = [
    [
      "unterminated quote",
      '2025-02-18,10,"Bad Payee,Business Checking,Advertising,100',
      /unterminated quoted field/i,
    ],
    [
      "quote in unquoted field",
      '2025-02-18,10,Bad"Payee,Business Checking,Advertising,100',
      /quote in unquoted field/i,
    ],
    [
      "trailing junk after closing quote",
      '2025-02-18,10,"Bad Payee"junk,Business Checking,Advertising,100',
      /after closing quote/i,
    ],
  ];

  for (const [name, row, expected] of cases) {
    await t.test(name, async (t) => {
      const bytes = Buffer.from([
        "date,amount,payee,account,category,business_use_pct",
        row,
        "",
      ].join("\n"));
      const project = await makeProject(t, 2025, [
        { path: `sources/bank/${name.replaceAll(" ", "-")}.csv`, bytes },
      ]);
      const before = await readdir(join(project, "work"));
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(importStructuredSources(db, { project }), expected);
        assert.equal(listSourceDocuments(db).length, 0);
        assert.equal(listTransactions(db).length, 0);
        assert.deepEqual(await readdir(join(project, "work")), before);
      } finally {
        db.close();
      }
    });
  }
});

test("inventory numericEligible cannot smuggle structured files from evidence folders", async (t) => {
  for (const folder of ["receipts", "mileage", "home_office"]) {
    await t.test(folder, async (t) => {
      const project = await makeProject(t, 2025, [
        { path: `sources/${folder}/smuggled.csv`, bytes: Buffer.from(csvRow()) },
      ]);
      const db = createBookkeepingStore(":memory:");
      try {
        await assert.rejects(
          importStructuredSources(db, { project }),
          new RegExp(`not an allowed structured source.*sources/${folder}/smuggled\\.csv`, "i")
        );
        assert.equal(listSourceDocuments(db).length, 0);
      } finally {
        db.close();
      }
    });
  }
});

test("invalid profile, malformed inventory, missing fields, and duplicate fact collisions fail clearly", async (t) => {
  await t.test("explicit tax year must match a valid profile", async (t) => {
    const project = await makeProject(t, 2025, []);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project, taxYear: 2024 }), /tax year.*does not match/i);
      await writeFile(join(project, "profile", "business-profile.json"), '{"taxYear":"2025"}\n');
      await assert.rejects(importStructuredSources(db, { project }), /valid integer taxYear/i);
    } finally {
      db.close();
    }
  });

  await t.test("malformed inventory", async (t) => {
    const project = await makeProject(t, 2025, []);
    await writeFile(join(project, "work", "source_inventory.json"), "{\n");
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /source_inventory\.json is not valid JSON/i);
    } finally {
      db.close();
    }
  });

  await t.test("missing and invalid transaction fields", async (t) => {
    const bytes = Buffer.from("date,amount,account\n2025-02-18,not-money,Business Checking\n");
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/bad.csv", bytes },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /missing required.*payee|invalid amount/i);
      assert.equal(listTransactions(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("same row facts in different sources remain distinct", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/a.csv", bytes: Buffer.from(csvRow({ amount: "10" })) },
      { path: "sources/cards/b.csv", bytes: Buffer.from(csvRow({ amount: "20" })) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await importStructuredSources(db, { project });
      assert.equal(listTransactions(db).length, 2);
      assert.equal(new Set(listTransactions(db).map((row) => row.tx_id)).size, 2);
    } finally {
      db.close();
    }
  });
});

test("unsupported workbook shape fails without mutation", async (t) => {
  const workbook = Workbook.create();
  const sheet = workbook.worksheets.add("Notes");
  sheet.getRange("A1:B2").values = [["label", "value"], ["total", 10]];
  const blob = await SpreadsheetFile.exportXlsx(workbook);
  const bytes = Buffer.from(blob.data);
  const project = await makeProject(t, 2025, [
    { path: "sources/cards/unsupported.xlsx", bytes },
  ]);
  const before = await readdir(join(project, "work"));
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(importStructuredSources(db, { project }), /unsupported workbook shape/i);
    assert.equal(listSourceDocuments(db).length, 0);
    assert.equal(listTransactions(db).length, 0);
    assert.deepEqual(await readdir(join(project, "work")), before);
  } finally {
    db.close();
  }
});

test("structured source and CSV resource bounds fail before database mutation", async (t) => {
  await t.test("compressed source bytes", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/oversize.csv", bytes: Buffer.from(csvRow()) },
    ]);
    await truncate(join(project, "sources", "bank", "oversize.csv"), 50 * 1024 * 1024 + 1);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /source.*50.*MB|source byte limit/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("CSV columns", async (t) => {
    const headers = ["date", "amount", "payee", "account", "direction"];
    while (headers.length < 101) headers.push(`extra_${headers.length}`);
    const values = ["2025-02-18", "10", "Vendor", "Checking", "outflow"];
    while (values.length < headers.length) values.push("");
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/columns.csv", bytes: Buffer.from(`${headers.join(",")}\n${values.join(",")}\n`) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /CSV column limit.*100/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("CSV field length", async (t) => {
    const longMemo = "x".repeat(100_001);
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/field.csv", bytes: Buffer.from(csvRow({ memo: longMemo })) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /CSV field length limit.*100000/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("CSV data rows", async (t) => {
    const header = "date,amount,payee,account,direction\n";
    const row = "2025-02-18,10,Vendor,Checking,outflow\n";
    const bytes = Buffer.from(header + row.repeat(100_001));
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/rows.csv", bytes },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(
        importStructuredSources(db, { project }),
        /CSV data row limit.*100000/i
      );
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });
});

test("XLSX ZIP expansion and workbook shape bounds fail before mutation", async (t) => {
  await t.test("central directory entry count", async (t) => {
    const valid = await xlsxBytes([
      ["2025-02-18", "2025-02-18", 10, "Vendor", "Checking", "", "Advertising", 100, "", "outflow"],
    ]);
    const crafted = withZipEntryCount(valid, 1_001);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/entries.xlsx", bytes: crafted },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /ZIP entry count limit.*1000/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("central directory expansion", async (t) => {
    const valid = await xlsxBytes([
      ["2025-02-18", "2025-02-18", 10, "Vendor", "Checking", "", "Advertising", 100, "", "outflow"],
    ]);
    const crafted = withCentralDirectoryUncompressedSize(valid, 200 * 1024 * 1024 + 1);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/expansion.xlsx", bytes: crafted },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /ZIP.*uncompressed|uncompressed.*limit/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("sheet count", async (t) => {
    const bytes = await xlsxWithSheetCount(21);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/sheets.xlsx", bytes },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /XLSX worksheet entry limit.*20/i);
      assert.equal(listSourceDocuments(db).length, 0);
    } finally {
      db.close();
    }
  });

  await t.test("worksheet columns", async (t) => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Wide");
    const headers = ["date", "amount", "payee", "account", "direction"];
    while (headers.length < 101) headers.push(`extra_${headers.length}`);
    const row = ["2025-02-18", 10, "Vendor", "Checking", "outflow"];
    while (row.length < 101) row.push("");
    sheet.getRange("A1:CW2").values = [headers, row];
    const blob = await SpreadsheetFile.exportXlsx(workbook);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/wide.xlsx", bytes: Buffer.from(blob.data) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /worksheet column limit.*100/i);
    } finally {
      db.close();
    }
  });

  await t.test("worksheet rows", async (t) => {
    const workbook = Workbook.create();
    const sheet = workbook.worksheets.add("Tall");
    sheet.getRange("A1:E2").values = [
      ["date", "amount", "payee", "account", "direction"],
      ["2025-02-18", 10, "Vendor", "Checking", "outflow"],
    ];
    sheet.getRange("A100002").values = [["limit marker"]];
    const blob = await SpreadsheetFile.exportXlsx(workbook);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/tall.xlsx", bytes: Buffer.from(blob.data) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /worksheet row limit.*100001/i);
    } finally {
      db.close();
    }
  });

  await t.test("total workbook cells", async (t) => {
    const workbook = Workbook.create();
    for (let index = 0; index < 11; index += 1) {
      const sheet = workbook.worksheets.add(`Cells${index + 1}`);
      sheet.getRange("A1:E2").values = [
        ["date", "amount", "payee", "account", "direction"],
        ["2025-02-18", 10, `Vendor ${index}`, "Checking", "outflow"],
      ];
      sheet.getRange("CV1000").values = [["limit marker"]];
    }
    const blob = await SpreadsheetFile.exportXlsx(workbook);
    const project = await makeProject(t, 2025, [
      { path: "sources/cards/cells.xlsx", bytes: Buffer.from(blob.data) },
    ]);
    const db = createBookkeepingStore(":memory:");
    try {
      await assert.rejects(importStructuredSources(db, { project }), /workbook cell limit.*1000000/i);
    } finally {
      db.close();
    }
  });
});

test("CLI requires --project and creates the project SQLite database", async (t) => {
  await assert.rejects(
    execFileAsync("node", [importCli]),
    (failure) => failure.code === 1 && /--project/.test(failure.stderr)
  );

  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
  ]);
  const { stdout } = await execFileAsync("node", [importCli, "--project", project]);
  assert.equal(JSON.parse(stdout).transactionCount, 1);
  const dbBytes = await readFile(join(project, "work", "bookkeeping.sqlite"));
  assert.ok(dbBytes.length > 0);
});

test("CLI accepts a preexisting regular database target", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/preexisting.csv", bytes: Buffer.from(csvRow()) },
  ]);
  await writeFile(join(project, "work", "bookkeeping.sqlite"), "");
  const { stdout } = await execFileAsync("node", [importCli, "--project", project]);
  assert.equal(JSON.parse(stdout).transactionCount, 1);
});

test("CLI creates and revalidates the database target around path-based SQLite open", async () => {
  const cli = await readFile(importCli, "utf8");
  assert.match(cli, /O_CREAT/);
  assert.match(cli, /O_EXCL/);
  assert.match(cli, /O_NOFOLLOW/);
  assert.match(cli, /\.dev/);
  assert.match(cli, /\.ino/);
  assert.match(cli, /DatabaseSync accepts a path, not a file descriptor/i);
  assert.match(cli, /database target changed during SQLite open/i);
});

test("CLI rejects malformed arguments before opening a database", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
  ]);
  for (const args of [
    ["--project", project, "--unknown", "x"],
    ["--project", project, "--project", project],
    ["--project", project, "--tax-year"],
    ["--project", project, "--tax-year", "1999"],
  ]) {
    await assert.rejects(execFileAsync("node", [importCli, ...args]));
  }
  await assert.rejects(readFile(join(project, "work", "bookkeeping.sqlite")), { code: "ENOENT" });
});

test("CLI rejects symlinked project, work directory, and database target", async (t) => {
  await t.test("project", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
    ]);
    const linkedProject = `${project}-link`;
    await symlink(project, linkedProject);
    t.after(() => rm(linkedProject, { force: true }));
    await assert.rejects(
      execFileAsync("node", [importCli, "--project", linkedProject]),
      (failure) => /project.*symbolic link/i.test(failure.stderr)
    );
  });

  await t.test("work", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
    ]);
    const work = join(project, "work");
    const target = join(project, "work-target");
    await rm(work, { recursive: true });
    await mkdir(target);
    await symlink(target, work);
    await assert.rejects(
      execFileAsync("node", [importCli, "--project", project]),
      (failure) => /work.*symbolic link/i.test(failure.stderr)
    );
  });

  await t.test("database", async (t) => {
    const project = await makeProject(t, 2025, [
      { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow()) },
    ]);
    const target = join(project, "outside.sqlite");
    await writeFile(target, "");
    await symlink(target, join(project, "work", "bookkeeping.sqlite"));
    await assert.rejects(
      execFileAsync("node", [importCli, "--project", project]),
      (failure) => /bookkeeping\.sqlite.*symbolic link/i.test(failure.stderr)
    );
  });
});

test("import carries external_txn_id into external_ref", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ext-ref-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/init-project.mjs",
    "--project", project, "--tax-year", "2025",
  ]);
  const csv =
    "date,amount,account,payee,direction,external_txn_id,category\n" +
    "2025-02-18,125.50,checking,Google Ads,outflow,llc1-T00042,Advertising\n";
  await mkdir(join(project, "sources", "bank"), { recursive: true });
  await writeFile(join(project, "sources", "bank", "checking.csv"), csv);
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/scan-sources.mjs", "--project", project,
  ]);
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/import-structured.mjs", "--project", project,
  ]);
  const db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
  try {
    const rows = listTransactions(db, { taxYear: 2025 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].external_ref, "llc1-T00042");
  } finally {
    db.close();
  }
});

test("empty external_txn_id cell stores null, not the string 'null'", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "ext-ref-empty-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/init-project.mjs",
    "--project", project, "--tax-year", "2025",
  ]);
  const csv =
    "date,amount,account,payee,direction,external_txn_id,category\n" +
    "2025-03-01,50.00,checking,Vendor,outflow,,Supplies\n";
  await mkdir(join(project, "sources", "bank"), { recursive: true });
  await writeFile(join(project, "sources", "bank", "checking.csv"), csv);
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/scan-sources.mjs", "--project", project,
  ]);
  await execFileAsync("node", [
    "skills/agentic-bookkeeping/scripts/import-structured.mjs", "--project", project,
  ]);
  const db = createBookkeepingStore(join(project, "work", "bookkeeping.sqlite"));
  try {
    const rows = listTransactions(db, { taxYear: 2025 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].external_ref, null);
  } finally {
    db.close();
  }
});

test("post_date in the following January imports (statement straddle)", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow({ date: "2025-12-30", postDate: "2026-01-05" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project, taxYear: 2025 });
    const rows = listTransactions(db, { taxYear: 2025 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].transaction_date, "2025-12-30");
    assert.equal(rows[0].post_date, "2026-01-05");
  } finally { db.close(); }
});

test("post_date within the tax year imports (regression)", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow({ date: "2025-12-30", postDate: "2025-12-31" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await importStructuredSources(db, { project, taxYear: 2025 });
    assert.equal(listTransactions(db, { taxYear: 2025 }).length, 1);
  } finally { db.close(); }
});

test("post_date beyond the following January is rejected", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow({ date: "2025-12-30", postDate: "2026-02-03" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project, taxYear: 2025 }),
      /post_date 2026-02-03 is outside tax year 2025 \(and not in the following January\)/,
    );
  } finally { db.close(); }
});

test("transaction_date outside the tax year is still rejected", async (t) => {
  const project = await makeProject(t, 2025, [
    { path: "sources/bank/activity.csv", bytes: Buffer.from(csvRow({ date: "2024-12-30", postDate: "2025-01-05" })) },
  ]);
  const db = createBookkeepingStore(":memory:");
  try {
    await assert.rejects(
      importStructuredSources(db, { project, taxYear: 2025 }),
      /transaction_date 2024-12-30 is outside tax year 2025/,
    );
  } finally { db.close(); }
});
