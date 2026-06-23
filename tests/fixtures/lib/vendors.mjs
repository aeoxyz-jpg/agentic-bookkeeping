// Dirty up a clean vendor name the way real statements do: random case,
// stray whitespace, and occasional bank-style prefixes/suffixes. Core token
// is always preserved so ground-truth stays human-checkable.
export function mangle(name, rng) {
  let s = name;
  const mode = rng.int(0, 4);
  if (mode === 0) s = s.toUpperCase();
  else if (mode === 1) s = s.toLowerCase();
  // else keep original case

  if (rng.int(0, 2) === 0) s = '  ' + s + ' ';            // stray whitespace
  if (rng.int(0, 3) === 0) s = s.replace(/ /g, '  ');     // double internal spaces

  const affix = rng.int(0, 4);
  if (affix === 0) s = 'SQ *' + s;                        // Square-style prefix
  else if (affix === 1) s = s + ' #' + rng.int(100, 999); // store number suffix
  else if (affix === 2) s = 'TST* ' + s;                  // terminal prefix
  return s;
}
