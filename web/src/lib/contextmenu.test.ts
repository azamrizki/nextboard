// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuEntry, MenuItem } from '../components/Menu';

const info = vi.fn();
vi.mock('../components/Toast', () => ({ toast: { info: (t: string) => info(t), error: vi.fn(), success: vi.fn() } }));

const cm = await import('./contextmenu');

const labels = (items: MenuEntry[]) => items.filter((i): i is MenuItem => typeof i === 'object' && !('type' in i)).map((i) => i.label);
const item = (items: MenuEntry[], label: string) => items.find((i): i is MenuItem => typeof i === 'object' && !('type' in i) && i.label === label);
const req = (target: Element) => ({ target, x: 10, y: 10, touch: false, keyboard: false });

describe('a text field menu', () => {
  const noop = { cut: vi.fn(), copy: vi.fn(), paste: vi.fn(), selectAll: vi.fn(), undo: vi.fn(), redo: vi.fn() };

  it('has the edit actions, and plain-text paste only where text can be rich', () => {
    expect(labels(cm.textFieldItems({ readOnly: false, selected: 'x', rich: false }, noop))).toEqual(['Cut', 'Copy', 'Paste', 'Select all', 'Undo', 'Redo']);
    expect(labels(cm.textFieldItems({ readOnly: false, selected: 'x', rich: true }, noop))).toContain('Paste as plain text');
  });

  it('turns off Cut and Copy with nothing selected, Cut and Paste when read-only', () => {
    const none = cm.textFieldItems({ readOnly: false, selected: '', rich: false }, noop);
    expect(item(none, 'Cut')?.disabled).toBe(true);
    expect(item(none, 'Copy')?.disabled).toBe(true);
    expect(item(none, 'Paste')?.disabled).toBe(false);
    const ro = cm.textFieldItems({ readOnly: true, selected: 'x', rich: false }, noop);
    expect(item(ro, 'Cut')?.disabled).toBe(true);
    expect(item(ro, 'Copy')?.disabled).toBe(false);
    expect(item(ro, 'Paste')?.disabled).toBe(true);
  });
});

describe('which menu a right-click gets', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main>
        <input id="name" value="hello">
        <input id="box" type="checkbox">
        <div id="area"><p id="inner">text <a id="link" href="https://example.com/x">the link</a></p><img id="pic" src="https://example.com/p.png" alt=""></div>
        <div class="code" id="code"><span id="codeline">ls</span></div>
        <p id="plain">plain words</p>
      </main>`;
  });
  afterEach(() => window.getSelection()?.removeAllRanges());
  const $ = (id: string) => document.getElementById(id)!;

  it('a text field gets its edit menu, a checkbox does not', () => {
    expect(cm.resolveMenu(req($('name'))).label).toBe('Text');
    expect(cm.editableOf($('box'))).toBeNull();
  });

  it('an area gets its own items, with the link under the pointer on top', () => {
    const off = cm.setContextMenu($('area'), () => ({ label: 'Area', items: [{ label: 'Area thing', onSelect: () => undefined }] }));
    const m = cm.resolveMenu(req($('link')));
    expect(m.label).toBe('Area');
    expect(labels(m.items)).toEqual(['Open link', 'Open in new tab', 'Copy link address', 'Copy link text', 'Area thing']);
    expect(labels(cm.resolveMenu(req($('pic'))).items)).toContain('Copy image address');
    off();
    expect(labels(cm.resolveMenu(req($('inner'))).items)).toContain('Reload');
  });

  it('an area that gives nothing passes it to the one around it', () => {
    const offOuter = cm.setContextMenu(document.querySelector('main')!, () => [{ label: 'Outer', onSelect: () => undefined }]);
    const offInner = cm.setContextMenu($('area'), () => null);
    expect(labels(cm.resolveMenu(req($('inner'))).items)).toEqual(['Outer']);
    offInner();
    offOuter();
  });

  it('a registered selector matches rendered HTML', () => {
    const off = cm.registerContextMenu('.code', () => ({ label: 'Code block', items: [{ label: 'Copy code', onSelect: () => undefined }] }));
    expect(cm.resolveMenu(req($('codeline'))).label).toBe('Code block');
    off();
    expect(cm.resolveMenu(req($('codeline'))).label).toBe('Page');
  });

  it('elsewhere: the selection, then the page', () => {
    expect(labels(cm.resolveMenu(req($('plain'))).items)).toEqual(['Select all', 'Back', 'Forward', 'Reload', 'Copy page link']);
    const range = document.createRange();
    range.selectNodeContents($('plain'));
    window.getSelection()!.addRange(range);
    const items = cm.resolveMenu(req($('plain'))).items;
    expect(labels(items)[0]).toBe('Copy');
    expect(items[0]).toMatchObject({ type: 'heading', label: '“plain words”' });
  });

  it('a chat message offers copy, quote and select', () => {
    const quote = vi.fn();
    const items = cm.messageItems($('plain'), { text: 'plain words', markdown: '*plain* words', quote });
    expect(labels(items)).toEqual(['Copy message', 'Copy as Markdown', 'Quote in reply', 'Select message text']);
    item(items, 'Quote in reply')!.onSelect();
    expect(quote).toHaveBeenCalledWith('plain words');
  });
});

describe('when the browser keeps its menu', () => {
  beforeEach(() => {
    document.body.innerHTML = '<input id="f"><p id="p">x</p>';
  });
  const f = () => document.getElementById('f');
  const p = () => document.getElementById('p');

  it('Shift + right-click with a mouse, while the setting is on', () => {
    expect(cm.browserKeeps({ shiftKey: true, button: 2 }, p(), false, true)).toBe(true);
    expect(cm.browserKeeps({ shiftKey: true, button: 2 }, p(), false, false)).toBe(false);
    expect(cm.browserKeeps({ shiftKey: false, button: 2 }, p(), false, true)).toBe(false);
    // Shift+F10 is the keyboard's menu, not the escape
    expect(cm.browserKeeps({ shiftKey: true, button: 0 }, p(), false, true)).toBe(false);
  });

  it('a long press in a text field, not elsewhere', () => {
    expect(cm.browserKeeps({ shiftKey: false, button: 2 }, f(), true, true)).toBe(true);
    expect(cm.browserKeeps({ shiftKey: false, button: 2 }, p(), true, true)).toBe(false);
  });

  it('the setting is kept per browser', () => {
    cm.setShiftOpensBrowserMenu(false);
    expect(localStorage.getItem('nb.ctxmenu.shift')).toBe('off');
    expect(cm.shiftOpensBrowserMenu()).toBe(false);
    cm.setShiftOpensBrowserMenu(true);
    expect(localStorage.getItem('nb.ctxmenu.shift')).toBeNull();
  });
});

describe('the listener', () => {
  let off: () => void;
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="own"></div><p id="p">x</p>';
    off = cm.installContextMenus();
  });
  afterEach(() => {
    off();
    cm.closeContextMenu();
    vi.useRealTimers();
  });
  const fire = (el: Element) => {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 6, button: 2 });
    el.dispatchEvent(e);
    return e;
  };

  it('always keeps the browser menu away and opens the app menu', () => {
    const e = fire(document.getElementById('p')!);
    expect(e.defaultPrevented).toBe(true);
    vi.runAllTimers();
    expect(cm.openedContextMenu()).toMatchObject({ label: 'Page', x: 5, y: 6, sheet: false });
  });

  it('stands down for an element that opened its own menu', () => {
    document.getElementById('own')!.addEventListener('contextmenu', (e) => e.preventDefault());
    expect(fire(document.getElementById('own')!).defaultPrevented).toBe(true);
    vi.runAllTimers();
    expect(cm.openedContextMenu()).toBeNull();
  });
});

describe('paste', () => {
  const setClipboard = (readText: () => Promise<string>) => Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true });
  beforeEach(() => {
    info.mockClear();
    document.body.innerHTML = '<input id="f" value="ab">';
  });

  it('inserts the clipboard at the caret, and the field hears an input event', async () => {
    setClipboard(() => Promise.resolve('XY'));
    const f = document.getElementById('f') as HTMLInputElement;
    f.setSelectionRange(1, 1);
    const heard = vi.fn();
    f.addEventListener('input', heard);
    expect(await cm.pasteInto(f)).toBe(true);
    expect(f.value).toBe('aXYb');
    expect(heard).toHaveBeenCalled();
  });

  it('says which keys paste when the clipboard cannot be read', async () => {
    setClipboard(() => Promise.reject(new Error('denied')));
    const f = document.getElementById('f') as HTMLInputElement;
    expect(await cm.pasteInto(f)).toBe(false);
    expect(f.value).toBe('ab');
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/^Press (Ctrl\+V|⌘V) to paste\.$/));
  });
});
