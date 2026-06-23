// A clean date is { y, m, d } with 1-based month. Each account renders its own way.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');

export const fmtISO = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
export const fmtUSSlash = ({ y, m, d }) => `${pad(m)}/${pad(d)}/${y}`;
export const fmtShortSlash = ({ y, m, d }) => `${m}/${d}/${String(y).slice(-2)}`;
export const fmtLongMonth = ({ y, m, d }) => `${MONTHS[m - 1]} ${d}, ${y}`;
