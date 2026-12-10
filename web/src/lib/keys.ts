// Shortcuts that follow the device. A shortcut is written once, 'Mod+Shift+P': Mod is ⌘ (metaKey)
// on a Mac or an iPad and Ctrl elsewhere. 'Ctrl' means the real Control key everywhere (a
// terminal's ^C, the assistant's Ctrl+Space). 'Shift+Alt+C|mac:Alt+Mod+C' gives the Mac its own
// keys. Chords are separated by a space: 'Mod+K Mod+\'.
//
// How labels are shown (⌘ symbols or 'Ctrl+…') can be pinned per browser in Settings ›
// Shortcuts; which key is Mod when pressed always follows the real platform.

import { useSyncExternalStore } from 'react';

export type ShortcutStyle = 'auto' | 'mac' | 'win';
export type Platform = 'macOS' | 'Windows' | 'Linux' | 'Android';

const KEY = 'nb.shortcuts';

type Nav = Navigator & { userAgentData?: { platform?: string } };

export function detectedPlatform(): Platform {
  if (typeof navigator === 'undefined') return 'Linux';
  const n = navigator as Nav;
  const ua = n.userAgent || '';
  const p = n.userAgentData?.platform || n.platform || ua;
  if (/android/i.test(p) || /android/i.test(ua)) return 'Android';
  // iPadOS says 'MacIntel' (with touch points): its keyboards have ⌘ too
  if (/mac|iphone|ipad|ipod|ios/i.test(p)) return 'macOS';
  if (/^win/i.test(p) || /windows/i.test(p)) return 'Windows';
  return 'Linux';
}

export function isMac(): boolean {
  return detectedPlatform() === 'macOS';
}

function readStyle(): ShortcutStyle {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'mac' || v === 'win') return v;
  } catch {
    /* storage blocked */
  }
  return 'auto';
}

const listeners = new Set<() => void>();
let style: ShortcutStyle = readStyle();

export const shortcutStyle = () => style;

export function setShortcutStyle(next: ShortcutStyle) {
  try {
    if (next === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    /* storage blocked: still applies to this tab */
  }
  if (next === style) return;
  style = next;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useShortcutStyle(): ShortcutStyle {
  return useSyncExternalStore(subscribe, () => style);
}

/** Labels are drawn the Mac way (⌘ symbols). */
export function macStyle(): boolean {
  return style === 'mac' || (style === 'auto' && isMac());
}

type KeyLike = { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean };

/** The command key is down: ⌘ on a Mac, Ctrl elsewhere. */
export function mod(e: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return isMac() ? e.metaKey : e.ctrlKey;
}

const MAC_MODS = ['Ctrl', 'Alt', 'Shift', 'Mod'] as const;
type Mod = (typeof MAC_MODS)[number];
const MAC_MOD_SYMBOL: Record<Mod, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Mod: '⌘' };
const MOD_NAMES: Record<string, Mod> = {
  mod: 'Mod',
  cmd: 'Mod',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
};
const MAC_KEYS: Record<string, string> = {
  enter: '↩',
  return: '↩',
  backspace: '⌫',
  delete: '⌦',
  del: '⌦',
  escape: '⎋',
  esc: '⎋',
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  arrowleft: '←',
  arrowright: '→',
  arrowup: '↑',
  arrowdown: '↓',
  tab: '⇥',
};

function variant(label: string, mac: boolean): string {
  const i = label.indexOf('|mac:');
  if (i < 0) return label;
  return mac ? label.slice(i + 5) : label.slice(0, i);
}

/** 'Ctrl+Shift++' → modifiers and the key ('+'). */
function parse(stroke: string): { mods: Set<Mod>; key: string } {
  const parts = stroke.split('+');
  let key = parts.pop() ?? '';
  if (key === '' && parts.length > 0) {
    parts.pop();
    key = '+';
  }
  const mods = new Set<Mod>();
  for (const p of parts) {
    const m = MOD_NAMES[p.toLowerCase()];
    if (m) mods.add(m);
  }
  return { mods, key };
}

function fmtStroke(stroke: string, mac: boolean): string {
  if (!stroke.includes('+') || stroke === '+') {
    if (!mac) return stroke;
    const m = MOD_NAMES[stroke.toLowerCase()];
    return m ? MAC_MOD_SYMBOL[m] : (MAC_KEYS[stroke.toLowerCase()] ?? stroke);
  }
  const { mods, key } = parse(stroke);
  if (mac) return MAC_MODS.filter((m) => mods.has(m)).map((m) => MAC_MOD_SYMBOL[m]).join('') + (MAC_KEYS[key.toLowerCase()] ?? key);
  // in the order written ('Shift+Alt+F', as VS Code shows it)
  const names = stroke
    .slice(0, stroke.length - key.length - 1)
    .split('+')
    .map((p) => MOD_NAMES[p.toLowerCase()])
    .filter((m): m is Mod => !!m)
    .map((m) => (m === 'Mod' ? 'Ctrl' : m));
  return [...new Set(names), key].join('+');
}

/** A shortcut as this browser shows it: '⇧⌘P' on a Mac, 'Ctrl+Shift+P' elsewhere. */
export function fmt(label: string): string {
  const mac = macStyle();
  return variant(label, mac)
    .split(' ')
    .map((s) => fmtStroke(s, mac))
    .join(' ');
}

/** The keys of a one-stroke shortcut, one keycap each: ['⇧', '⌘', 'P'] or ['Ctrl', 'Shift', 'P']. */
export function keyCaps(label: string): string[] {
  const mac = macStyle();
  const { mods, key } = parse(variant(label, mac));
  if (mac) return [...MAC_MODS.filter((m) => mods.has(m)).map((m) => MAC_MOD_SYMBOL[m]), MAC_KEYS[key.toLowerCase()] ?? key];
  return fmtStroke(variant(label, mac), false).split('+').filter(Boolean).concat(key === '+' ? ['+'] : []);
}

const ARIA_KEYS: Record<string, string> = { esc: 'Escape', del: 'Delete', left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown', '+': 'Plus' };

/** The aria-keyshortcuts value of a one-stroke shortcut, for the real platform (none for a chord). */
export function ariaKeys(label: string): string | undefined {
  const mac = isMac();
  const stroke = variant(label, mac);
  if (!stroke || stroke.includes(' ')) return undefined;
  const { mods, key } = parse(stroke);
  const names: string[] = [];
  if (mods.has('Ctrl') || (mods.has('Mod') && !mac)) names.push('Control');
  if (mods.has('Mod') && mac) names.push('Meta');
  if (mods.has('Alt')) names.push('Alt');
  if (mods.has('Shift')) names.push('Shift');
  return [...names, ARIA_KEYS[key.toLowerCase()] ?? key].join('+');
}

const CODES: Record<string, string> = {
  '\\': 'Backslash',
  '/': 'Slash',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ',': 'Comma',
  '.': 'Period',
  '`': 'Backquote',
  '=': 'Equal',
  '-': 'Minus',
  ';': 'Semicolon',
  "'": 'Quote',
  space: 'Space',
};
const KEY_NAMES: Record<string, string> = {
  esc: 'Escape',
  del: 'Delete',
  return: 'Enter',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  space: ' ',
};

/** The letter pressed, in lower case: what it types, unless that is no Latin letter (⌥ on a Mac,
 * a Cyrillic layout), then the key's place. Other keys give e.key in lower case. */
export function keyLetter(e: { key: string; code?: string }): string {
  if (/^[a-z]$/i.test(e.key)) return e.key.toLowerCase();
  const m = /^Key([A-Z])$/.exec(e.code ?? '');
  return m ? m[1].toLowerCase() : e.key.toLowerCase();
}

function keyMatches(e: KeyLike, key: string): boolean {
  if (/^[a-z]$/i.test(key)) return keyLetter(e) === key.toLowerCase();
  if (/^[0-9]$/.test(key)) return e.key === key || e.code === `Digit${key}` || e.code === `Numpad${key}`;
  const lower = key.toLowerCase();
  const name = KEY_NAMES[lower] ?? key;
  if (e.key === name || e.key.toLowerCase() === name.toLowerCase()) return true;
  const code = CODES[lower];
  return !!code && e.code === code;
}

/** The event is this one-stroke shortcut, modifiers exactly. */
export function match(e: KeyLike, shortcut: string): boolean {
  const mac = isMac();
  const { mods, key } = parse(variant(shortcut, mac));
  const ctrl = mods.has('Ctrl') || (mods.has('Mod') && !mac);
  const meta = mods.has('Mod') && mac;
  if (e.ctrlKey !== ctrl || e.metaKey !== meta || e.altKey !== mods.has('Alt') || e.shiftKey !== mods.has('Shift')) return false;
  return keyMatches(e, key);
}
