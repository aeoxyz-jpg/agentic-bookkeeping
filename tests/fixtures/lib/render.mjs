import { csvDoc } from './csv.mjs';
import { buildXlsx } from './xlsx.mjs';
import { fmtISO, fmtUSSlash, fmtShortSlash, fmtLongMonth } from './dates.mjs';
import { mangle } from './vendors.mjs';
import { AMOUNT_FORMATTERS } from './amounts.mjs';
import { FORMAT_PROFILES } from './formats.mjs';

const DATE_FMT = { iso: fmtISO, usSlash: fmtUSSlash, shortSlash: fmtShortSlash, longMonth: fmtLongMonth };

function rowsFor(account, truth) {
  return truth.filter((t) => t.account === account);
}

function forceQuotedDoc(rows) {
  const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  return rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n';
}

export function renderAccount(account, truth, rng, profile = FORMAT_PROFILES.default) {
  const recs = rowsFor(account, truth);
  const e = profile[account];
  const date = DATE_FMT[e.dateFmt];
  const amt = AMOUNT_FORMATTERS[e.amountFmt];

  if (account === 'business_checking') {
    let balance = 5000;
    const rows = [e.headers];
    for (const t of recs) {
      balance = Math.round((balance + t.amount) * 100) / 100;
      rows.push([date(t.date), mangle(t.vendor, rng), amt(t.amount), amt(balance)]);
    }
    return { format: 'csv', content: csvDoc(rows) };
  }

  if (account === 'savings') {
    const rows = [e.headers];
    for (const t of recs) rows.push([date(t.date), mangle(t.vendor, rng), amt(t.amount)]);
    return { format: 'csv', content: csvDoc(rows) };
  }

  if (account === 'business_credit_card') {
    const rows = [e.headers];
    for (const t of recs) {
      // RNG draw order MUST stay: platformCategory first, then mangle (byte-identity of default).
      const platCat = platformCategory(t, rng);
      const vendor = mangle(t.vendor, rng);
      const row = e.postDate
        ? [date(t.date), date(t.date), vendor, amt(t.amount), platCat]
        : [date(t.date), vendor, amt(t.amount), platCat];
      rows.push(row);
    }
    return { format: 'xlsx', content: buildXlsx(rows) };
  }

  if (account === 'personal_credit_card') {
    const rows = [e.headers];
    for (const t of recs) {
      const vendor = mangle(t.vendor, rng);
      if (e.amountMode === 'dual') {
        const charge = t.amount < 0 ? Math.abs(t.amount).toFixed(2) : '';
        const credit = t.amount > 0 ? t.amount.toFixed(2) : '';
        rows.push([date(t.date), vendor, charge, credit]);
      } else {
        rows.push([date(t.date), vendor, amt(t.amount)]);
      }
    }
    return e.quoting === 'force'
      ? { format: 'csv', content: forceQuotedDoc(rows) }
      : { format: 'csv', content: csvDoc(rows) };
  }

  throw new Error(`unknown account ${account}`);
}

function platformCategory(t, rng) {
  // Issuer's auto-category is noisy and not aligned to Schedule C.
  const guesses = ['Merchandise', 'Business Services', 'Travel', 'Restaurant', 'Fuel', 'Other', 'Uncategorized'];
  return rng.pick(guesses);
}
