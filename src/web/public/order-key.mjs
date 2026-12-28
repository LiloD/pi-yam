const DIGITS = 'abcdefghijklmnopqrstuvwxyz';
const MIN_DIGIT = DIGITS[0];

export function isValidOrderKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false;
  for (const ch of key) if (!DIGITS.includes(ch)) return false;
  return key.at(-1) !== MIN_DIGIT;
}

function midpoint(a, b) {
  if (b !== '' && a >= b) return null;
  if (b !== '') {
    let n = 0;
    while ((a.charAt(n) || MIN_DIGIT) === b.charAt(n)) n += 1;
    if (n > 0) {
      const rest = midpoint(a.slice(n), b.slice(n));
      return rest === null ? null : b.slice(0, n) + rest;
    }
  }
  const digitA = a === '' ? 0 : DIGITS.indexOf(a.charAt(0));
  const digitB = b === '' ? DIGITS.length : DIGITS.indexOf(b.charAt(0));
  if (digitA < 0 || digitB < 0) return null;
  if (digitB - digitA > 1) return DIGITS.charAt(Math.round((digitA + digitB) / 2));
  if (b.length > 1) return b.charAt(0);
  const rest = midpoint(a.slice(1), '');
  return rest === null ? null : DIGITS.charAt(digitA) + rest;
}

export function orderKeyBetween(before, after) {
  const a = before ?? '';
  const b = after ?? '';
  if (a !== '' && !isValidOrderKey(a)) return null;
  if (b !== '' && !isValidOrderKey(b)) return null;
  if (b !== '' && a >= b) return null;
  return midpoint(a, b);
}

export function topOrderKey(keys) {
  let first = null;
  for (const key of keys || []) {
    if (!isValidOrderKey(key)) continue;
    if (first === null || key < first) first = key;
  }
  return orderKeyBetween(null, first);
}
