const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const KIND_BY_ACCOUNT = {
  checking: "bank", savings: "bank",
  business_cc: "cards", personal_cc: "cards",
};

const CANONICAL_HEADERS = [
  "date", "post_date", "amount", "account", "payee", "direction",
  "external_txn_id", "category", "memo",
];

export function normalizeDate(raw) {
  const s = String(raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(s);
  if (m) {
    return `20${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  m = /^([A-Za-z]{3,})\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (month) return `${m[3]}-${String(month).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  }
  throw new Error(`Unparseable date: ${raw}`);
}

export function normalizeAmount(raw) {
  const s = String(raw ?? "").trim().replace(/[$,\s]/g, "");
  if (s === "" || !/^[+-]?\d+(\.\d+)?$/.test(s)) {
    throw new Error(`Unparseable amount: ${raw}`);
  }
  return Math.abs(Number(s)).toFixed(2);
}

export function normalizeDirection(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "credit") return "inflow";
  if (s === "debit") return "outflow";
  throw new Error(`Unknown direction: ${raw}`);
}

export function isRecognizedAccountFile(fileName) {
  const account = fileName.replace(/\.csv$/i, "");
  return Object.prototype.hasOwnProperty.call(KIND_BY_ACCOUNT, account);
}

export function accountInfoForFile(fileName) {
  const account = fileName.replace(/\.csv$/i, "");
  const kind = KIND_BY_ACCOUNT[account];
  if (!kind) throw new Error(`${fileName} is not a recognized transaction account`);
  return { account, kind };
}

// Minimal RFC-4180-ish CSV parser; strips a leading UTF-8 BOM.
function parseCSV(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""));
}

export function normalizeRows(csvText, fileName) {
  const { account } = accountInfoForFile(fileName);
  const matrix = parseCSV(csvText);
  if (matrix.length < 2) return [];
  const header = matrix[0].map((h) => h.trim());
  const idx = (name) => header.indexOf(name);
  const required = ["txn_id", "txn_date", "amount", "direction", "vendor"];
  for (const col of required) {
    if (idx(col) === -1) throw new Error(`Missing ${col} column in ${fileName}`);
  }
  return matrix.slice(1).map((cells) => {
    const get = (name) => (idx(name) === -1 ? "" : cells[idx(name)] ?? "");
    const date = normalizeDate(get("txn_date"));
    const postRaw = get("post_date");
    return {
      date,
      post_date: postRaw.trim() === "" ? date : normalizeDate(postRaw),
      amount: normalizeAmount(get("amount")),
      account,
      payee: get("vendor"),
      direction: normalizeDirection(get("direction")),
      external_txn_id: get("txn_id"),
      category: get("category"),
      memo: get("memo"),
    };
  });
}

export function toCanonicalCSV(rows) {
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [CANONICAL_HEADERS.join(",")];
  for (const r of rows) lines.push(CANONICAL_HEADERS.map((h) => esc(r[h] ?? "")).join(","));
  return `${lines.join("\n")}\n`;
}
