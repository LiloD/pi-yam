import crypto from 'node:crypto';

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const LOWER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function isSafePathName(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && !id.includes('..');
}

export function randomSuffix(length = 6) {
  let out = '';
  for (let i = 0; i < length; i++) out += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
  return out;
}
