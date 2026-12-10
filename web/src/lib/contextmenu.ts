// Right-click is the app's (DESIGN.md §3.0): the browser's own menu never shows. A listener on
// the document takes every contextmenu event first. An element's own onContextMenu still opens
// its own menu (it calls preventDefault); when none did, the menu comes from what was clicked:
// a text field → its edit menu; else the nearest area that supplies items (useContextMenu,
// setContextMenu, registerContextMenu), with a link or a picture under the pointer on top; else
// the selected text and the page's own items. ContextMenuHost draws it, as a sheet on a touch
// screen. Shift + right-click with a mouse keeps the browser's menu (a setting per browser), and
// a long press in a text field keeps the system's (paste, dictation, spelling).

import { useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import type { MenuEntry, MenuItem } from '../components/Menu';
import { toast } from '../components/Toast';
import { copyText } from './clipboard';
import { fmt } from './keys';

export interface MenuRequest {
  target: Element;
  x: number;
  y: number;
  touch: boolean;
  keyboard: boolean;
}

export interface MenuSpec {
  label: string;
  items: MenuEntry[];
}

/** What an area offers for a right-click on it; null passes it on to the area around it. */
export type MenuProvider = (req: MenuRequest) => MenuSpec | MenuEntry[] | null | undefined;

const byElement = new WeakMap<Element, MenuProvider>();
const bySelector: { selector: string; provider: MenuProvider }[] = [];

/** The menu of an element (not a hook: a terminal or other non-React owner). */
export function setContextMenu(el: Element, provider: MenuProvider): () => void {
  byElement.set(el, provider);
  return () => {
    if (byElement.get(el) === provider) byElement.delete(el);
  };
}

/** The menu of every element that matches (rendered HTML the app does not draw itself). */
export function registerContextMenu(selector: string, provider: MenuProvider): () => void {
  const entry = { selector, provider };
  bySelector.push(entry);
  return () => {
    const i = bySelector.indexOf(entry);
    if (i >= 0) bySelector.splice(i, 1);
  };
}

/** The menu of the element in ref (whichever it is after a render); the provider is read when the menu opens. */
export function useContextMenu(ref: RefObject<Element | null>, provider: MenuProvider) {
  const latest = useRef(provider);
  latest.current = provider;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return setContextMenu(el, (req) => latest.current(req));
  });
}

// ---- what is under the pointer ----

const TEXT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']);

export type Editable = HTMLInputElement | HTMLTextAreaElement | HTMLElement;

/** The text field the element is in: an input that takes text, a textarea or an editable host. */
export function editableOf(el: Element | null): Editable | null {
  // a terminal's hidden textarea is the terminal's
  if (!el || el.closest('.xterm')) return null;
  if (el instanceof HTMLInputElement) return TEXT_TYPES.has(el.type.toLowerCase()) ? el : null;
  if (el instanceof HTMLTextAreaElement) return el;
  const host = el.closest<HTMLElement>('[contenteditable]:not([contenteditable="false"])');
  return host && host.isContentEditable ? host : null;
}

const isField = (el: Editable): el is HTMLInputElement | HTMLTextAreaElement => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

function fieldSelection(el: Editable): string {
  if (isField(el)) {
    try {
      const s = el.selectionStart ?? 0;
      const e = el.selectionEnd ?? 0;
      // a password is never copied out
      return el.type === 'password' ? '' : el.value.slice(s, e);
    } catch {
      return ''; // a number input has no selection to read
    }
  }
  const sel = window.getSelection();
  return sel && sel.rangeCount && el.contains(sel.anchorNode) ? sel.toString() : '';
}

function readOnly(el: Editable): boolean {
  return isField(el) ? el.readOnly || el.disabled : !el.isContentEditable;
}

/** The provider nearest the target, and what it gave. */
export function providedMenu(req: MenuRequest): MenuSpec | null {
  for (let el: Element | null = req.target; el; el = el.parentElement) {
    const own = byElement.get(el);
    const got = own ? own(req) : null;
    const spec = got ?? bySelector.find((s) => el!.matches(s.selector))?.provider(req);
    if (spec) {
      const out = Array.isArray(spec) ? { label: 'Actions', items: spec } : spec;
      if (out.items.length) return out;
    }
  }
  return null;
}

// ---- actions ----

/** Text typed in at the caret, as if the user did: a React-controlled field sees an input event. */
export function insertText(el: Editable, text: string) {
  el.focus();
  if (document.execCommand?.('insertText', false, text)) return;
  if (!isField(el)) return;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  let start = el.value.length;
  let end = start;
  try {
    start = el.selectionStart ?? start;
    end = el.selectionEnd ?? start;
  } catch {
    /* no selection on this type */
  }
  const next = el.value.slice(0, start) + text + el.value.slice(end);
  if (setter) setter.call(el, next);
  else el.value = next;
  try {
    el.setSelectionRange(start + text.length, start + text.length);
  } catch {
    /* as above */
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** The clipboard's text, or null with a hint to paste with the keys (denied, or no API here). */
export async function readClipboard(shortcut = 'Mod+V'): Promise<string | null> {
  try {
    if (!navigator.clipboard?.readText) throw new Error('no clipboard');
    return await navigator.clipboard.readText();
  } catch {
    toast.info(`Press ${fmt(shortcut)} to paste.`);
    return null;
  }
}

/** Paste the clipboard into a field; false when it could not be read (a hint is shown). */
export async function pasteInto(el: Editable, shortcut = 'Mod+V'): Promise<boolean> {
  const text = await readClipboard(shortcut);
  if (text === null) return false;
  insertText(el, text);
  return true;
}

export async function copyAndTell(text: string) {
  if (!(await copyText(text))) toast.error('Could not copy: the browser did not allow it.');
}

/** Select the whole of an element's text. */
export function selectContents(el: Element) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** The selected text when it lies (at least partly) inside el. */
export function selectionIn(el: Element): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  return el.contains(sel.anchorNode) || el.contains(sel.focusNode) ? sel.toString() : '';
}

/** An element's text as shown, without its buttons and the like (a code block's head). */
export function plainText(el: HTMLElement, skip = 'button, .nc-code-head, [aria-hidden="true"]'): string {
  const hidden = Array.from(el.querySelectorAll<HTMLElement>(skip));
  const was = hidden.map((h) => h.style.display);
  hidden.forEach((h) => (h.style.display = 'none'));
  const text = el.innerText ?? el.textContent ?? '';
  hidden.forEach((h, i) => (h.style.display = was[i]));
  return text.trim();
}

/** Text as a Markdown quote, put in a message box after what is there. */
export function quoteInto(box: HTMLTextAreaElement, text: string) {
  const quote = text
    .trim()
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  box.focus();
  const end = box.value.length;
  box.setSelectionRange(end, end);
  insertText(box, `${box.value && !box.value.endsWith('\n') ? '\n' : ''}${quote}\n\n`);
}

// ---- the menus ----

export interface MessageMenuOptions {
  /** The message as shown (plain text). */
  text: string;
  /** Its source, when it was written in Markdown. */
  markdown?: string;
  /** Quote the selection (or all of it) in the reply box. */
  quote?: (text: string) => void;
  /** The chat's own actions on it (Reply, Show the console…). */
  actions?: MenuEntry[];
}

/** A chat message: copy it (or what is selected of it), quote it, the chat's actions, select it. */
export function messageItems(body: Element, o: MessageMenuOptions): MenuEntry[] {
  const selected = selectionIn(body);
  const copies: MenuEntry[] = [
    ...(selected ? [{ label: 'Copy selection', icon: 'copy', shortcut: 'Mod+C', onSelect: () => void copyAndTell(selected) } as MenuItem] : []),
    { label: 'Copy message', icon: 'copy', disabled: !o.text, onSelect: () => void copyAndTell(o.text) },
    ...(o.markdown ? [{ label: 'Copy as Markdown', icon: 'markdown', onSelect: () => void copyAndTell(o.markdown!) } as MenuItem] : []),
  ];
  const quote = o.quote;
  const acts: MenuEntry[] = [...(quote ? [{ label: 'Quote in reply', icon: 'reply', onSelect: () => quote(selected || o.text) } as MenuItem] : []), ...(o.actions ?? [])];
  return joined([copies, acts, [{ label: 'Select message text', icon: 'selectAll', onSelect: () => selectContents(body) }]]);
}

export interface TextFieldState {
  readOnly: boolean;
  selected: string;
  rich: boolean;
}

export interface TextFieldActions {
  cut: () => void;
  copy: () => void;
  paste: (plain: boolean) => void;
  selectAll: () => void;
  undo: () => void;
  redo: () => void;
}

export function textFieldItems(s: TextFieldState, a: TextFieldActions): MenuEntry[] {
  return [
    { label: 'Cut', icon: 'scissors', shortcut: 'Mod+X', disabled: s.readOnly || !s.selected, onSelect: a.cut },
    { label: 'Copy', icon: 'copy', shortcut: 'Mod+C', disabled: !s.selected, onSelect: a.copy },
    { label: 'Paste', icon: 'clipboard', shortcut: 'Mod+V', disabled: s.readOnly, onSelect: () => a.paste(false) },
    ...(s.rich ? [{ label: 'Paste as plain text', icon: 'clipboard', shortcut: 'Mod+Shift+V|mac:Alt+Shift+Mod+V', disabled: s.readOnly, onSelect: () => a.paste(true) } as MenuItem] : []),
    'sep',
    { label: 'Select all', icon: 'selectAll', shortcut: 'Mod+A', onSelect: a.selectAll },
    'sep',
    { label: 'Undo', icon: 'undo', shortcut: 'Mod+Z', disabled: s.readOnly, onSelect: a.undo },
    { label: 'Redo', icon: 'redo', shortcut: 'Mod+Shift+Z', disabled: s.readOnly, onSelect: a.redo },
  ];
}

function textFieldMenu(el: Editable): MenuSpec {
  const selected = fieldSelection(el);
  // the menu takes the focus: what was selected in an editable host is put back first
  const sel = window.getSelection();
  const range = !isField(el) && sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  const back = () => {
    el.focus();
    if (range) {
      const s = window.getSelection();
      s?.removeAllRanges();
      s?.addRange(range);
    }
  };
  const run = (cmd: string) => {
    back();
    document.execCommand?.(cmd);
  };
  return {
    label: 'Text',
    items: textFieldItems(
      { readOnly: readOnly(el), selected, rich: !isField(el) },
      {
        cut: () => {
          void copyAndTell(selected);
          back();
          if (!document.execCommand?.('delete')) insertText(el, '');
        },
        copy: () => void copyAndTell(selected),
        paste: (plain) => {
          void readClipboard(plain ? 'Mod+Shift+V|mac:Alt+Shift+Mod+V' : 'Mod+V').then((text) => {
            if (text === null) return;
            back();
            insertText(el, text);
          });
        },
        selectAll: () => {
          back();
          if (isField(el)) el.select();
          else document.execCommand?.('selectAll');
        },
        undo: () => run('undo'),
        redo: () => run('redo'),
      },
    ),
  };
}

const usable = (href: string) => !!href && !/^(javascript:|#$)/i.test(href);

export function linkItems(a: HTMLAnchorElement): MenuEntry[] {
  const href = a.href;
  const text = (a.textContent ?? '').trim();
  return [
    { type: 'heading', label: href },
    { label: 'Open link', icon: 'external', onSelect: () => a.click() },
    { label: 'Open in new tab', icon: 'external', shortcut: 'Mod+Click', onSelect: () => window.open(href, '_blank', 'noopener,noreferrer') },
    { label: 'Copy link address', icon: 'link', onSelect: () => void copyAndTell(href) },
    ...(text && text !== href ? [{ label: 'Copy link text', icon: 'copy', onSelect: () => void copyAndTell(text) } as MenuItem] : []),
  ];
}

async function copyImage(img: HTMLImageElement) {
  try {
    const png = new Promise<Blob>((done, fail) => {
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext('2d')?.drawImage(img, 0, 0);
      c.toBlob((b) => (b ? done(b) : fail(new Error('no image'))), 'image/png');
    });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  } catch {
    toast.error('Could not copy the image: the browser did not allow it.');
  }
}

export function imageItems(img: HTMLImageElement): MenuEntry[] {
  const src = img.currentSrc || img.src;
  const canCopy = typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write && window.isSecureContext;
  return [
    { label: 'Open image in new tab', icon: 'image', onSelect: () => window.open(src, '_blank', 'noopener,noreferrer') },
    ...(canCopy ? [{ label: 'Copy image', icon: 'copy', disabled: !img.complete || !img.naturalWidth, onSelect: () => void copyImage(img) } as MenuItem] : []),
    { label: 'Copy image address', icon: 'link', onSelect: () => void copyAndTell(src) },
  ];
}

const snippet = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return `“${one.length > 40 ? `${one.slice(0, 39)}…` : one}”`;
};

export function selectionItems(selected: string): MenuEntry[] {
  return [
    { type: 'heading', label: snippet(selected) },
    { label: 'Copy', icon: 'copy', shortcut: 'Mod+C', onSelect: () => void copyAndTell(selected) },
  ];
}

/** What the page offers anywhere: the browser's own menu is gone, its navigation is not. */
export function pageItems(target: Element): MenuEntry[] {
  const region = target.closest('[role="dialog"], main') ?? document.body;
  return [
    { label: 'Select all', icon: 'selectAll', shortcut: 'Mod+A', onSelect: () => selectContents(region) },
    'sep',
    { label: 'Back', icon: 'chevronLeft', shortcut: 'Alt+Left|mac:Mod+[', disabled: history.length <= 1, onSelect: () => history.back() },
    { label: 'Forward', icon: 'chevronRight', shortcut: 'Alt+Right|mac:Mod+]', onSelect: () => history.forward() },
    { label: 'Reload', icon: 'refresh', shortcut: 'Mod+R', onSelect: () => location.reload() },
    'sep',
    { label: 'Copy page link', icon: 'link', onSelect: () => void copyAndTell(location.href) },
  ];
}

function joined(parts: MenuEntry[][]): MenuEntry[] {
  return parts.filter((p) => p.length).flatMap((p, i) => (i ? ['sep' as const, ...p] : p));
}

/**
 * The menu for a right-click no element handled itself: a text field's; else the link or picture
 * under the pointer on top of the nearest area's items, or of the selection's and the page's.
 */
export function resolveMenu(req: MenuRequest): MenuSpec {
  const field = editableOf(req.target);
  if (field) return textFieldMenu(field);
  const link = req.target.closest<HTMLAnchorElement>('a[href]');
  const img = req.target instanceof HTMLImageElement ? req.target : null;
  const top = joined([link && usable(link.getAttribute('href') ?? '') ? linkItems(link) : [], img && (img.currentSrc || img.src) ? imageItems(img) : []]);
  const area = providedMenu(req);
  if (area) return { label: area.label, items: joined([top, area.items]) };
  const selected = window.getSelection()?.toString() ?? '';
  return { label: link ? 'Link' : img ? 'Image' : 'Page', items: joined([top, selected.trim() ? selectionItems(selected) : [], pageItems(req.target)]) };
}

// ---- the open menu ----

export interface OpenMenu extends MenuSpec {
  id: number;
  x: number;
  y: number;
  sheet: boolean;
}

let open: OpenMenu | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function openContextMenu(spec: MenuSpec, at: { x: number; y: number; sheet?: boolean }) {
  open = { ...spec, id: ++seq, x: at.x, y: at.y, sheet: !!at.sheet };
  emit();
}

export const openedContextMenu = () => open;

export function closeContextMenu() {
  if (!open) return;
  open = null;
  emit();
}

export function useOpenContextMenu(): OpenMenu | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => open,
  );
}

// ---- Shift + right-click: the browser's menu (per browser, like the shortcut style) ----

const SHIFT_KEY = 'nb.ctxmenu.shift';
const shiftListeners = new Set<() => void>();
let shiftOn = (() => {
  try {
    return localStorage.getItem(SHIFT_KEY) !== 'off';
  } catch {
    return true;
  }
})();

export const shiftOpensBrowserMenu = () => shiftOn;

export function setShiftOpensBrowserMenu(on: boolean) {
  try {
    if (on) localStorage.removeItem(SHIFT_KEY);
    else localStorage.setItem(SHIFT_KEY, 'off');
  } catch {
    /* storage blocked: still applies to this tab */
  }
  if (on === shiftOn) return;
  shiftOn = on;
  shiftListeners.forEach((fn) => fn());
}

export function useShiftOpensBrowserMenu(): boolean {
  return useSyncExternalStore(
    (fn) => {
      shiftListeners.add(fn);
      return () => shiftListeners.delete(fn);
    },
    () => shiftOn,
  );
}

// ---- the listener ----

/** Whether the browser keeps this right-click: Shift with a mouse (when on), a finger in a text field. */
export function browserKeeps(e: { shiftKey: boolean; button: number }, target: Element | null, touch: boolean, shiftSetting: boolean): boolean {
  if (touch) return !!editableOf(target);
  return shiftSetting && e.shiftKey && e.button === 2;
}

/** Where a menu opened from the keyboard hangs: at the focused element. */
function keyboardPoint(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  const x = Math.min(Math.max(r.left + Math.min(r.width / 2, 24), 0), window.innerWidth - 1);
  const y = Math.min(Math.max(r.top + Math.min(r.height, 32), 0), window.innerHeight - 1);
  return { x, y };
}

export function installContextMenus(root: Document = document): () => void {
  let pointer = { type: '', at: 0 };
  let keyedAt = 0;
  const fromKeys = new WeakSet<Event>();

  const down = (e: PointerEvent) => {
    pointer = { type: e.pointerType, at: Date.now() };
  };

  const onKey = (e: KeyboardEvent) => {
    const menuKey = e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey);
    if (!menuKey || e.defaultPrevented) return;
    e.preventDefault();
    const el = (document.activeElement && document.activeElement !== document.body ? document.activeElement : document.querySelector('main')) ?? document.body;
    const { x, y } = keyboardPoint(el);
    keyedAt = Date.now();
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window });
    fromKeys.add(ev);
    el.dispatchEvent(ev);
  };

  const onMenu = (e: MouseEvent) => {
    // a long press already answered (lib/longpress.ts), or a menu opened by the keys came twice
    if (e.defaultPrevented) return;
    const keyboard = fromKeys.has(e);
    if (!keyboard && e.isTrusted && e.button !== 2 && Date.now() - keyedAt < 600) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const raw = e.target as Node | null;
    const target = raw instanceof Element ? raw : (raw?.parentElement ?? null);
    if (!target) return;
    const touch = !keyboard && pointer.type === 'touch' && Date.now() - pointer.at < 3000;
    if (!keyboard && browserKeeps(e, target, touch, shiftOn)) return;
    // the event's own handlers run after this one: one that calls preventDefault opens its menu
    let handled = false;
    const prevent = e.preventDefault;
    e.preventDefault = function preventDefault(this: Event) {
      handled = true;
      prevent.call(this);
    };
    prevent.call(e);
    const req: MenuRequest = { target, x: e.clientX, y: e.clientY, touch, keyboard };
    window.setTimeout(() => {
      if (handled || !target.isConnected) return;
      openContextMenu(resolveMenu(req), { x: req.x, y: req.y, sheet: touch });
    }, 0);
  };

  root.addEventListener('pointerdown', down, true);
  root.addEventListener('keydown', onKey, true);
  root.addEventListener('contextmenu', onMenu, true);
  return () => {
    root.removeEventListener('pointerdown', down, true);
    root.removeEventListener('keydown', onKey, true);
    root.removeEventListener('contextmenu', onMenu, true);
  };
}
