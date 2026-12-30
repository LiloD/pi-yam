export const DEFAULT_LAUNCHER_SHORTCUT = 'Mod+K';

const MOD_ALIASES = new Map([
  ['mod', 'Mod'],
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['meta', 'Meta'],
  ['cmd', 'Meta'],
  ['command', 'Meta'],
  ['⌘', 'Meta'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['opt', 'Alt'],
  ['shift', 'Shift'],
]);

const MOD_ORDER = ['Mod', 'Ctrl', 'Meta', 'Alt', 'Shift'];

const NAMED_KEYS = new Map([
  ['space', 'Space'],
  ['enter', 'Enter'],
  ['return', 'Enter'],
  ['tab', 'Tab'],
  ['backspace', 'Backspace'],
  ['delete', 'Delete'],
  ['escape', 'Escape'],
  ['esc', 'Escape'],
  ['home', 'Home'],
  ['end', 'End'],
  ['pageup', 'PageUp'],
  ['pagedown', 'PageDown'],
  ['arrowup', 'ArrowUp'],
  ['arrowdown', 'ArrowDown'],
  ['arrowleft', 'ArrowLeft'],
  ['arrowright', 'ArrowRight'],
  ...Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`]),
]);

const CODE_KEYS = new Map([
  ['Space', 'Space'],
  ['Enter', 'Enter'],
  ['NumpadEnter', 'Enter'],
  ['Tab', 'Tab'],
  ['Backspace', 'Backspace'],
  ['Delete', 'Delete'],
  ['Escape', 'Escape'],
  ['Home', 'Home'],
  ['End', 'End'],
  ['PageUp', 'PageUp'],
  ['PageDown', 'PageDown'],
  ['ArrowUp', 'ArrowUp'],
  ['ArrowDown', 'ArrowDown'],
  ['ArrowLeft', 'ArrowLeft'],
  ['ArrowRight', 'ArrowRight'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Backslash', '\\'],
  ['Minus', '-'],
  ['Equal', '='],
  ['Backquote', '`'],
]);

const KEY_LABELS = new Map([
  ['Space', 'Space'],
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
  ['ArrowLeft', '←'],
  ['ArrowRight', '→'],
]);

const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Alt', 'Shift', 'OS']);

function isKeyToken(token) {
  if (!token) return false;
  if (/^[A-Z0-9]$/.test(token)) return true;
  if ([',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`'].includes(token)) return true;
  if (NAMED_KEYS.has(token.toLowerCase())) return true;
  return /^F([1-9]|1[0-2])$/.test(token);
}

function normalizeKeyToken(raw) {
  if (typeof raw !== 'string') return null;
  const token = raw.trim();
  if (!token) return null;
  if (token.length === 1) {
    const upper = token.toUpperCase();
    const key = /[A-Z0-9]/.test(upper) ? upper : token;
    return isKeyToken(key) ? key : null;
  }
  const named = NAMED_KEYS.get(token.toLowerCase());
  if (named) return named;
  const upper = token.toUpperCase();
  if (/^F([1-9]|1[0-2])$/.test(upper)) return upper;
  return null;
}

function hasPrimaryModifier(mods) {
  return mods.has('Mod') || mods.has('Ctrl') || mods.has('Meta') || mods.has('Alt');
}

function canonical(mods, key) {
  const parts = MOD_ORDER.filter((name) => mods.has(name));
  parts.push(key);
  return parts.join('+');
}

export function parseShortcut(value) {
  if (typeof value !== 'string') return null;
  const parts = value
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return null;
  const mods = new Set();
  let key = null;
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    const mod = MOD_ALIASES.get(token.toLowerCase()) || MOD_ALIASES.get(token);
    if (mod) {
      mods.add(mod);
      continue;
    }
    if (i !== parts.length - 1) return null;
    const normalized = normalizeKeyToken(token);
    if (!normalized) return null;
    key = normalized;
  }
  if (!key || !hasPrimaryModifier(mods)) return null;
  if (mods.has('Mod') && (mods.has('Ctrl') || mods.has('Meta'))) return null;
  return { mods, key };
}

export function normalizeShortcut(value) {
  const parsed = parseShortcut(value);
  return parsed ? canonical(parsed.mods, parsed.key) : null;
}

export function isPureModifierKey(key) {
  return MODIFIER_KEYS.has(String(key || ''));
}

export function isMacPlatform(platform = globalThis.navigator?.platform || globalThis.navigator?.userAgent || '') {
  return /mac|iphone|ipad|ipod|darwin/i.test(String(platform));
}

function keyLabel(key) {
  return KEY_LABELS.get(key) || key;
}

export function formatShortcut(value, platform) {
  const parsed = parseShortcut(value);
  if (!parsed) return value === null || value === undefined ? '' : String(value);
  const mac = isMacPlatform(platform);
  const label = keyLabel(parsed.key);
  if (mac) {
    const order = [
      ['Ctrl', '⌃'],
      ['Alt', '⌥'],
      ['Shift', '⇧'],
      ['Mod', '⌘'],
      ['Meta', '⌘'],
    ];
    const symbols = order.filter(([name]) => parsed.mods.has(name)).map(([, symbol]) => symbol).join('');
    return `${symbols}${label}`;
  }
  const names = { Mod: 'Ctrl', Ctrl: 'Ctrl', Meta: 'Meta', Alt: 'Alt', Shift: 'Shift' };
  return `${MOD_ORDER.filter((name) => parsed.mods.has(name)).map((name) => names[name]).join('+')}+${label}`;
}

export function keyTokenFromEvent(event) {
  if (!event) return null;
  const code = typeof event.code === 'string' ? event.code : '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  if (CODE_KEYS.has(code)) return CODE_KEYS.get(code);
  const rawKey = typeof event.key === 'string' ? event.key : '';
  if (!rawKey || isPureModifierKey(rawKey)) return null;
  if (rawKey === ' ') return 'Space';
  if (rawKey.length === 1) return normalizeKeyToken(rawKey);
  return NAMED_KEYS.get(rawKey.toLowerCase()) || null;
}

export function shortcutFromEvent(event, platform) {
  if (!event || event.isComposing) return null;
  const key = keyTokenFromEvent(event);
  if (!key) return null;
  const mac = isMacPlatform(platform);
  const mods = new Set();
  if (mac) {
    if (event.metaKey) mods.add('Mod');
    if (event.ctrlKey) mods.add('Ctrl');
  } else if (event.ctrlKey && event.metaKey) {
    mods.add('Ctrl');
    mods.add('Meta');
  } else if (event.ctrlKey) {
    mods.add('Mod');
  } else if (event.metaKey) {
    mods.add('Meta');
  }
  if (event.altKey) mods.add('Alt');
  if (event.shiftKey) mods.add('Shift');
  if (!hasPrimaryModifier(mods)) return null;
  if (mods.has('Mod') && (mods.has('Ctrl') || mods.has('Meta'))) return null;
  return canonical(mods, key);
}

export function shortcutMatches(event, shortcut, platform) {
  const parsed = parseShortcut(shortcut);
  if (!parsed || !event || event.isComposing) return false;
  if (keyTokenFromEvent(event) !== parsed.key) return false;
  const mac = isMacPlatform(platform);
  const wantMeta = parsed.mods.has('Meta') || (parsed.mods.has('Mod') && mac);
  const wantCtrl = parsed.mods.has('Ctrl') || (parsed.mods.has('Mod') && !mac);
  if (Boolean(event.metaKey) !== wantMeta) return false;
  if (Boolean(event.ctrlKey) !== wantCtrl) return false;
  if (Boolean(event.altKey) !== parsed.mods.has('Alt')) return false;
  if (Boolean(event.shiftKey) !== parsed.mods.has('Shift')) return false;
  return true;
}
