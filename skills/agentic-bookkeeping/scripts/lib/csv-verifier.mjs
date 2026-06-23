function parseCSV(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i += 1; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ""));
}

function toObjects(text) {
  const matrix = parseCSV(text);
  const header = matrix[0].map((h) => h.trim());
  return matrix.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])));
}

// Compare two cell values: numeric if both parse as finite numbers, else string-exact.
function cellEqual(a, b) {
  const na = Number(a), nb = Number(b);
  if (a !== "" && b !== "" && Number.isFinite(na) && Number.isFinite(nb)) {
    return Math.round(na * 100) === Math.round(nb * 100);
  }
  return String(a) === String(b);
}

export function diffTable(expectedText, actualText, { key, deterministic, tolerant = [] }) {
  const exp = new Map(toObjects(expectedText).map((r) => [r[key], r]));
  const act = new Map(toObjects(actualText).map((r) => [r[key], r]));
  const differences = [];
  for (const [k, er] of exp) {
    const ar = act.get(k);
    if (!ar) { differences.push({ key: k, issue: "missing in actual" }); continue; }
    for (const col of deterministic) {
      if (!cellEqual(er[col] ?? "", ar[col] ?? "")) {
        differences.push({ key: k, column: col, expected: er[col], actual: ar[col] });
      }
    }
  }
  for (const k of act.keys()) if (!exp.has(k)) differences.push({ key: k, issue: "extra in actual" });
  return { ok: differences.length === 0, differences, tolerantColumns: tolerant };
}
