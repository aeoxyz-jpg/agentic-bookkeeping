// Amount renderers. Each takes a JS number (signed) and returns a string the way
// a real export would print it. Used by render.mjs via the format profile.

function withThousands(absStr) {
  const [int, frac] = absStr.split('.');
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + frac;
}

export const AMOUNT_FORMATTERS = {
  // "$1,234.56" / "-$1,234.56" — the legacy money() format.
  dollarThousands(n) {
    const neg = n < 0;
    return (neg ? '-$' : '$') + withThousands(Math.abs(n).toFixed(2));
  },
  // "750.00" / "-12.50" — toFixed(2), no symbol.
  plain(n) {
    return n.toFixed(2);
  },
  // "(84.53)" for negatives, "150.00" for non-negatives, no symbol.
  parenNegative(n) {
    return n < 0 ? '(' + Math.abs(n).toFixed(2) + ')' : n.toFixed(2);
  },
  // "-84.53" / "150.00" — keeps the sign, no symbol, no parens.
  signedPlain(n) {
    return n.toFixed(2);
  },
};
