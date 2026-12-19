import crypto from 'node:crypto';

const ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const LOWER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

const RESERVED_PATH_NAMES = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

export function isSafePathName(id) {
  return (
    typeof id === 'string' &&
    SAFE_ID_RE.test(id) &&
    !id.includes('..') &&
    !id.endsWith('.') &&
    !RESERVED_PATH_NAMES.has(id.toLowerCase())
  );
}

export function randomSuffix(length = 6) {
  let out = '';
  for (let i = 0; i < length; i++) out += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)];
  return out;
}
