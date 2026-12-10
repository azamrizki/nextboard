import { afterEach, describe, expect, it, vi } from 'vitest';
import { ariaKeys, detectedPlatform, fmt, isMac, keyCaps, match, mod, setShortcutStyle } from './keys';

function onDevice(nav: { platform?: string; userAgent?: string; uaPlatform?: string; maxTouchPoints?: number }) {
  vi.stubGlobal('navigator', {
    platform: nav.platform ?? '',
    userAgent: nav.userAgent ?? '',
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    userAgentData: nav.uaPlatform ? { platform: nav.uaPlatform } : undefined,
  });
}

const mac = () => onDevice({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)' });
const win = () => onDevice({ uaPlatform: 'Windows', platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });

function key(k: string, code: string, mods: { ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {}) {
  return { key: k, code, ctrlKey: !!mods.ctrl, metaKey: !!mods.meta, altKey: !!mods.alt, shiftKey: !!mods.shift };
}

afterEach(() => {
  setShortcutStyle('auto');
  vi.unstubAllGlobals();
});

describe('detectedPlatform', () => {
  it('reads the client hints first, then navigator.platform, then the user agent', () => {
    onDevice({ uaPlatform: 'macOS', platform: 'Win32' });
    expect(detectedPlatform()).toBe('macOS');
    win();
    expect(detectedPlatform()).toBe('Windows');
    onDevice({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64' });
    expect(detectedPlatform()).toBe('Linux');
    onDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    expect(detectedPlatform()).toBe('macOS');
  });

  it('counts an iPad as a Mac and an Android phone as Android', () => {
    onDevice({ platform: 'MacIntel', maxTouchPoints: 5, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' });
    expect(isMac()).toBe(true);
    onDevice({ platform: 'Linux armv81', userAgent: 'Mozilla/5.0 (Linux; Android 14; 23049PCD8G)' });
    expect(detectedPlatform()).toBe('Android');
    expect(isMac()).toBe(false);
  });

  it('does not take darwin for Windows', () => {
    onDevice({ platform: 'darwin' });
    expect(detectedPlatform()).toBe('Linux');
  });
});

describe('fmt', () => {
  it('writes Ctrl on Windows and Linux', () => {
    win();
    expect(fmt('Mod+Shift+P')).toBe('Ctrl+Shift+P');
    expect(fmt('Ctrl+C')).toBe('Ctrl+C');
    expect(fmt('Mod+K Mod+\\')).toBe('Ctrl+K Ctrl+\\');
    expect(fmt('Alt+W')).toBe('Alt+W');
    expect(fmt('Mod+Enter')).toBe('Ctrl+Enter');
    expect(fmt('Shift+Alt+C|mac:Alt+Mod+C')).toBe('Shift+Alt+C');
    expect(fmt('Mod++')).toBe('Ctrl++');
  });

  it('writes symbols on a Mac, in the order of the macOS menus', () => {
    mac();
    expect(fmt('Mod+Shift+P')).toBe('⇧⌘P');
    expect(fmt('Mod+Alt+S')).toBe('⌥⌘S');
    expect(fmt('Shift+Mod+Alt+Ctrl+X')).toBe('⌃⌥⇧⌘X');
    expect(fmt('Ctrl+C')).toBe('⌃C');
    expect(fmt('Ctrl+Space')).toBe('⌃Space');
    expect(fmt('Mod+K Mod+\\')).toBe('⌘K ⌘\\');
    expect(fmt('Mod+Enter')).toBe('⌘↩');
    expect(fmt('Mod+Backspace')).toBe('⌘⌫');
    expect(fmt('Mod+Delete')).toBe('⌘⌦');
    expect(fmt('Esc')).toBe('⎋');
    expect(fmt('Alt+Left')).toBe('⌥←');
    expect(fmt('Shift+Tab')).toBe('⇧⇥');
    expect(fmt('Shift+Alt+C|mac:Alt+Mod+C')).toBe('⌥⌘C');
    expect(fmt('Mod++')).toBe('⌘+');
  });

  it('follows the style chosen in this browser', () => {
    win();
    setShortcutStyle('mac');
    expect(fmt('Mod+S')).toBe('⌘S');
    mac();
    setShortcutStyle('win');
    expect(fmt('Mod+S')).toBe('Ctrl+S');
    setShortcutStyle('auto');
    expect(fmt('Mod+S')).toBe('⌘S');
  });
});

describe('mod and match', () => {
  it('reads ⌘ on a Mac and Ctrl elsewhere, whatever the labels show', () => {
    mac();
    setShortcutStyle('win');
    expect(mod(key('s', 'KeyS', { meta: true }))).toBe(true);
    expect(mod(key('s', 'KeyS', { ctrl: true }))).toBe(false);
    win();
    setShortcutStyle('mac');
    expect(mod(key('s', 'KeyS', { ctrl: true }))).toBe(true);
    expect(mod(key('s', 'KeyS', { meta: true }))).toBe(false);
  });

  it('checks the modifiers exactly', () => {
    win();
    expect(match(key('k', 'KeyK', { ctrl: true }), 'Mod+K')).toBe(true);
    expect(match(key('K', 'KeyK', { ctrl: true, shift: true }), 'Mod+K')).toBe(false);
    expect(match(key('P', 'KeyP', { ctrl: true, shift: true }), 'Mod+Shift+P')).toBe(true);
    expect(match(key('k', 'KeyK', { meta: true }), 'Mod+K')).toBe(false);
    mac();
    expect(match(key('k', 'KeyK', { meta: true }), 'Mod+K')).toBe(true);
    expect(match(key('k', 'KeyK', { ctrl: true }), 'Mod+K')).toBe(false);
    expect(match(key(' ', 'Space', { ctrl: true }), 'Ctrl+Space')).toBe(true);
  });

  it('knows a letter by its key code when ⌥ types another character', () => {
    mac();
    expect(match(key('∑', 'KeyW', { alt: true }), 'Alt+W')).toBe(true);
    expect(match(key('«', 'Backslash', { meta: true, alt: true }), 'Mod+Alt+\\')).toBe(true);
    expect(match(key('ç', 'KeyC', { meta: true, alt: true }), 'Shift+Alt+C|mac:Alt+Mod+C')).toBe(true);
    win();
    expect(match(key('C', 'KeyC', { shift: true, alt: true }), 'Shift+Alt+C|mac:Alt+Mod+C')).toBe(true);
    expect(match(key('Enter', 'Enter', { ctrl: true }), 'Mod+Enter')).toBe(true);
    expect(match(key('Escape', 'Escape'), 'Esc')).toBe(true);
  });
});

describe('keyCaps', () => {
  it('gives one keycap per key', () => {
    win();
    expect(keyCaps('Mod+Shift+P')).toEqual(['Ctrl', 'Shift', 'P']);
    expect(keyCaps('Ctrl+`')).toEqual(['Ctrl', '`']);
    expect(keyCaps('Mod++')).toEqual(['Ctrl', '+']);
    mac();
    expect(keyCaps('Mod+Shift+P')).toEqual(['⇧', '⌘', 'P']);
    expect(keyCaps('Ctrl+`')).toEqual(['⌃', '`']);
  });
});

describe('ariaKeys', () => {
  it('names the keys the ARIA way for the real platform', () => {
    win();
    expect(ariaKeys('Mod+Shift+P')).toBe('Control+Shift+P');
    expect(ariaKeys('Mod+K Mod+\\')).toBeUndefined();
    mac();
    expect(ariaKeys('Mod+Shift+P')).toBe('Meta+Shift+P');
    expect(ariaKeys('Ctrl+Space')).toBe('Control+Space');
  });
});
