// Real exports quote a field when it contains comma, quote, CR, LF, or
// leading/trailing whitespace. Embedded quotes are doubled.
export function csvField(value) {
  const s = String(value);
  const needsQuote = /[",\r\n]/.test(s) || s !== s.trim();
  if (!needsQuote) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function csvRow(fields) {
  return fields.map(csvField).join(',');
}

export function csvDoc(rows) {
  return rows.map(csvRow).join('\r\n') + '\r\n';
}
