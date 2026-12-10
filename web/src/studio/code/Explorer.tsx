// File tree of the Code workbench: folders load when opened, so node_modules and vendor
// cost nothing until asked for. Git colours and letters on the rows, ignored files dimmed,
// new/rename inline in the tree, drag to move, keyboard as in VS Code. Copy, Cut and Paste
// work on files and folders; Paste also takes files from the computer.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type KeyboardEvent } from 'react';
import { clipboardFiles } from '../../board/files';
import { dragHasFiles, droppedFiles } from '../../lib/fileDrop';
import { Button } from '../../components/Button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Checkbox } from '../../components/form';
import { Icon } from '../../components/Icon';
import { ContextMenu, type MenuEntry } from '../../components/Menu';
import { toast } from '../../components/Toast';
import { useMachines } from '../../store';
import { downloadMachineFile, MAX_DOWNLOAD } from '../../lib/download';
import { fmt, keyLetter, mod } from '../../lib/keys';
import { fileClip, type FileClip } from './fileClip';
import { iconSrc, useIconTheme } from './iconTheme';
import { isPartRoot } from './partGroups';
import { asFileKey, cleanAbs, fileKey, isRootKey, joinKey, keyUnder, LOCAL_MACHINE, parentKey, splitKey, type FileKey } from './paths';
import { DRAG_PATH, DRAG_PATHS, movable, rangeOf, readDragPaths, topLevel } from './treeSelect';
import { useWs } from './useWs';
import { extOf, nameOf, type ViewTreeEntry, type Workspace } from './workspace';

const EXT_TONE: Record<string, string> = {};
const tone = (color: string, exts: string[]) => exts.forEach((e) => (EXT_TONE[e] = color));
tone('var(--syn-title)', ['ts', 'tsx', 'mts', 'cts', 'go', 'c', 'h', 'cc', 'cpp', 'hpp', 'swift', 'dart']);
tone('var(--syn-number)', ['js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'json5', 'py', 'java', 'kt', 'kts']);
tone('var(--syn-attr)', ['css', 'scss', 'less', 'html', 'htm', 'vue', 'svelte', 'xml', 'svg']);
tone('var(--syn-keyword)', ['php', 'rb', 'cs', 'lua', 'sql', 'graphql', 'proto']);
tone('var(--syn-meta)', ['rs', 'yaml', 'yml', 'toml', 'ini', 'env', 'lock']);
tone('var(--syn-string)', ['sh', 'bash', 'zsh', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'mp4', 'webm', 'mp3']);
tone('var(--c-primary-300)', ['md', 'markdown', 'mdx', 'txt', 'rst']);

export const fileColor = (name: string) => EXT_TONE[extOf(name)];

/** The badge a file type gets when no icon theme is chosen (the islands design): two letters on its tone. */
const BADGE: Record<string, string> = {};
const badge = (text: string, exts: string[]) => exts.forEach((e) => (BADGE[e] = text));
badge('TS', ['ts', 'mts', 'cts']);
badge('TX', ['tsx']);
badge('JS', ['js', 'mjs', 'cjs']);
badge('JX', ['jsx']);
badge('{}', ['json', 'jsonc', 'json5']);
badge('MD', ['md', 'markdown', 'mdx']);
badge('CS', ['css', 'scss', 'less']);
badge('<>', ['html', 'htm', 'xml', 'svg']);
badge('GO', ['go']);
badge('PY', ['py']);
badge('RS', ['rs']);
badge('PH', ['php']);
badge('RB', ['rb']);
badge('VU', ['vue']);
badge('SV', ['svelte']);
badge('JV', ['java']);
badge('KT', ['kt', 'kts']);
badge('C', ['c', 'h']);
badge('C+', ['cc', 'cpp', 'hpp']);
badge('SW', ['swift']);
badge('DT', ['dart']);
badge('YM', ['yaml', 'yml']);
badge('TM', ['toml']);
badge('SH', ['sh', 'bash', 'zsh']);
badge('SQ', ['sql']);
badge('LK', ['lock']);
badge('EN', ['env']);
badge('TX', ['txt']);
const badgeOf = (name: string) => BADGE[extOf(name)] ?? (name.startsWith('.env') ? 'EN' : '');

/** A file's or folder's icon: from the icon theme when one is chosen, else a type badge or a plain icon. */
export function FileIcon({ name, dir, open }: { name: string; dir?: boolean; open?: boolean }) {
  useIconTheme();
  const src = iconSrc(name, !!dir, !!open);
  if (src) return <img className="wb-icon wb-icon-img" src={src} alt="" draggable={false} />;
  if (dir) return <Icon name={open ? 'folderOpen' : 'folder'} className="wb-icon wb-icon-dir" />;
  const text = badgeOf(name);
  const color = fileColor(name);
  if (text) {
    return (
      <span className="wb-icon wb-fbadge" style={{ '--fb': color ?? 'var(--c-grey)' } as CSSProperties} aria-hidden="true">
        {text}
      </span>
    );
  }
  return <Icon name="file" className="wb-icon" style={{ color }} />;
}

interface Props {
  ws: Workspace;
  /** Absent: no board to add to (the Code view, DESIGN.md §3.19). */
  onAddFile?: (path: string) => void;
  onAddFolder?: (dir: string) => void;
  onTerminal: (dir: string) => void;
  onAsk: (path: string) => void;
}

interface Row {
  kind: 'entry' | 'input' | 'msg';
  key: string;
  depth: number;
  /** The row's file key (in a Root card the top rows are the parts' folders). */
  path: FileKey;
  entry?: ViewTreeEntry;
  msg?: string;
  error?: boolean;
}

/** The key of what Copy or Cut put aside (it keeps the machine and the real path). */
const clipKey = (c: FileClip): FileKey | null => (c.path.startsWith('//') ? asFileKey(c.path) : cleanAbs(c.path) ? fileKey(c.machineId || LOCAL_MACHINE, c.path) : null);

const ROOT_FIRST = 'Pick a part’s folder first: the root of the project is a view of its parts.';

function InlineInput({ ws, placeholder }: { ws: Workspace; placeholder: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const committed = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // renaming selects the name without its extension, as in VS Code
    const dot = el.value.lastIndexOf('.');
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }, []);
  const commit = async () => {
    if (committed.current) return;
    committed.current = true;
    if (!(await ws.commitInput(ref.current?.value ?? ''))) {
      committed.current = false;
      ref.current?.focus();
    }
  };
  return (
    <input
      ref={ref}
      className="wb-row-input mono"
      aria-label={placeholder}
      placeholder={placeholder}
      defaultValue={ws.input?.value ?? ''}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') void commit();
        else if (e.key === 'Escape') {
          committed.current = true;
          ws.cancelInput();
        }
      }}
      onBlur={() => void commit()}
    />
  );
}

/** Dragging in the tree moves without asking once the owner said so (kept in this browser). */
const NO_ASK_MOVE = 'nb.wb.dragMoveNoAsk';

/** The names of several rows, for a dialog: the first few and how many more. */
function NameList({ keys }: { keys: FileKey[] }) {
  const shown = keys.slice(0, 6);
  return (
    <ul className="wb-namelist">
      {shown.map((k) => (
        <li key={k} className="mono truncate">
          {nameOf(k)}
        </li>
      ))}
      {keys.length > shown.length && <li className="wb-namelist-more">and {keys.length - shown.length} more</li>}
    </ul>
  );
}

export function Explorer({ ws, onAddFile, onAddFolder, onTerminal, onAsk }: Props) {
  useWs(ws);
  const machines = useMachines();
  const [menu, setMenu] = useState<{ x: number; y: number; path: FileKey; entry: ViewTreeEntry | null } | null>(null);
  const [trash, setTrash] = useState<FileKey[] | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  /** A drag about to move rows, waiting for Move (unless the owner said not to ask). */
  const [moving, setMoving] = useState<{ sources: FileKey[]; dir: FileKey } | null>(null);
  const [noAsk, setNoAsk] = useState(false);
  /** A folder the drag rests on opens after a moment. */
  const hoverOpen = useRef<{ path: string; timer: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const clip = useSyncExternalStore(fileClip.subscribe, fileClip.get);
  const clipped = useMemo(() => (clip ? (clip.paths ?? [clip.path]).flatMap((p) => clipKey({ ...clip, path: p }) ?? []) : []), [clip]);
  const multi = ws.paths.multi;
  const machineName = (id: string) => (id === LOCAL_MACHINE || !id ? 'This PC' : (machines.find((m) => m.id === id)?.name ?? id));

  const rows = useMemo(() => {
    const out: Row[] = [];
    const inputRow = (dir: FileKey, depth: number) => {
      const inp = ws.input;
      if (inp && inp.kind !== 'rename' && inp.dir === dir) out.push({ kind: 'input', key: `input:${dir}`, depth, path: dir });
    };
    const walk = (dir: FileKey, depth: number) => {
      inputRow(dir, depth);
      const slot = ws.items.get(dir);
      if (!slot || slot === 'loading') {
        out.push({ kind: 'msg', key: `msg:${dir}`, depth, path: dir, msg: 'Loading…' });
        return;
      }
      if (!Array.isArray(slot)) {
        out.push({ kind: 'msg', key: `msg:${dir}`, depth, path: dir, msg: slot.error, error: true });
        return;
      }
      for (const e of slot) {
        // hidden = ignored by git; everything else shows, dotfiles too
        if (e.hidden && !ws.showIgnored) continue;
        // a Root card's top rows are the parts, with their folder's key
        const p = e.key ?? joinKey(dir, e.name);
        if (ws.input?.kind === 'rename' && ws.input.path === p) {
          out.push({ kind: 'input', key: `input:${p}`, depth, path: p, entry: e });
        } else {
          out.push({ kind: 'entry', key: p, depth, path: p, entry: e });
        }
        if (e.dir && ws.expanded.has(p)) walk(p, depth + 1);
      }
      if (ws.truncated.has(dir)) out.push({ kind: 'msg', key: `more:${dir}`, depth, path: dir, msg: 'This folder has more entries than can be listed.' });
      if (!slot.length && depth === 0 && !ws.input) out.push({ kind: 'msg', key: 'empty', depth, path: dir, msg: 'This folder is empty.' });
    };
    walk(ws.rootKey, 0);
    return out;
    // the workspace mutates in place: its version is the dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, ws.version]);

  useEffect(() => {
    if (ws.selected) listRef.current?.querySelector('.wb-row.is-focus')?.scrollIntoView({ block: 'nearest' });
  }, [ws.revealTick, ws.selected]);

  /** The rows the tree shows, in order: what a range or Ctrl+A takes. */
  const shownKeys = () => rows.flatMap((r) => (r.kind === 'entry' ? [r.path] : []));
  /** A part's own folder (a Root card's top row) stays where it is. */
  const fixed = (k: FileKey) => isRootKey(k) || isPartRoot(ws.paths, k) || !ws.paths.mountOf(k);
  /** What cut, copy, trash and a drag act on: the chosen rows, a folder with what it holds. */
  const acting = () => topLevel(ws.chosenKeys()).filter((k) => !fixed(k));

  /** New items land in the selected folder, or next to the selected file (in a Root card, nothing lands at the root itself). */
  const targetDir = (): FileKey => {
    const sel = ws.selected ? asFileKey(ws.selected) : null;
    if (!sel || isRootKey(sel) || !ws.paths.mountOf(sel)) return ws.rootKey;
    return ws.items.has(sel) || rows.some((r) => r.path === sel && r.entry?.dir) ? sel : (parentKey(sel) ?? ws.rootKey);
  };

  const failed = (err: unknown) => toast.error(err instanceof Error ? err.message : String(err));

  /** The tree's paths also go on the clipboard: pasted into a console or an order, they say which files. */
  const putAside = (paths: FileKey[], cut: boolean) => {
    if (!paths.length) return;
    const parts = paths.map((p) => splitKey(p));
    if (parts.some((p) => p.machineId !== parts[0].machineId)) {
      toast.error('Files can only be put aside together from one machine.');
      return;
    }
    const abs = parts.map((p) => p.abs);
    fileClip.set({ machineId: parts[0].machineId, path: abs[0], cut, ...(abs.length > 1 ? { paths: abs } : {}) });
    void navigator.clipboard?.writeText(abs.join('\n')).catch(() => undefined);
  };

  /** From the menu the browser only hands over pictures, and only on https. */
  const pasteFromMenu = async (dir: FileKey) => {
    if (isRootKey(dir)) {
      toast.info(ROOT_FIRST);
      return;
    }
    if (fileClip.get()) return ws.pasteClip(dir);
    const items = await navigator.clipboard?.read?.().catch(() => null);
    const files: File[] = [];
    for (const item of items ?? []) {
      const type = item.types.find((t) => t.startsWith('image/'));
      if (type) files.push(new File([await item.getType(type)], `image.${type.slice(6).split('+')[0]}`, { type }));
    }
    if (files.length) await ws.pasteFiles(dir, files);
    else toast.info(`Press ${fmt('Mod+V')} in the file tree to paste from your computer.`);
  };

  // Keys arrive as clipboard events, on the document: their target follows the page's text
  // selection, not the focus. The inline rename box has the focus when it is its own paste.
  const target = useRef(targetDir);
  target.current = targetDir;
  const actingRef = useRef(acting);
  actingRef.current = acting;
  const putAsideRef = useRef(putAside);
  putAsideRef.current = putAside;
  useEffect(() => {
    const focused = () => document.activeElement === listRef.current;
    const onCopy = (e: ClipboardEvent) => {
      // a part's own folder stays where it is
      const keys = actingRef.current();
      if (!focused() || !keys.length) return;
      e.preventDefault();
      e.clipboardData?.setData('text/plain', keys.map((k) => splitKey(k).abs).join('\n'));
      putAsideRef.current(keys, e.type === 'cut');
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!focused()) return;
      e.preventDefault();
      const dir = target.current();
      if (isRootKey(dir)) {
        toast.info(ROOT_FIRST);
        return;
      }
      const files = clipboardFiles(e.clipboardData);
      void (files.length ? ws.pasteFiles(dir, files) : ws.pasteClip(dir)).catch(failed);
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCopy);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCopy);
      document.removeEventListener('paste', onPaste);
    };
  }, [ws]);

  // moved away by another tile's tree: this one still lists it
  const lastClip = useRef(clip);
  useEffect(() => {
    const last = lastClip.current;
    lastClip.current = clip;
    const froms = last?.cut && !clip ? (last.paths ?? [last.path]).flatMap((p) => clipKey({ ...last, path: p }) ?? []) : [];
    for (const dir of new Set(froms.map((f) => parentKey(f)))) if (dir && ws.items.has(dir)) void ws.loadDir(dir);
  }, [clip, ws]);

  const openEntry = (r: Row, pin: boolean) => {
    if (!r.entry) return;
    ws.chooseOnly(r.path);
    if (r.entry.dir) ws.toggleDir(r.path);
    // a preview leaves the keys with the tree, as in VS Code: Ctrl+C after a click means the file
    else ws.open(r.path, { pin, keepFocus: !pin });
  };

  /** A click with Ctrl (⌘) adds or takes out a row, with Shift takes the rows from the anchor; neither opens it. */
  const clickRow = (r: Row, ev: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
    if (ev.shiftKey) {
      const range = rangeOf(shownKeys(), ws.anchor ?? ws.selected, r.path);
      if (!(ev.ctrlKey || ev.metaKey)) ws.chosen.clear();
      for (const k of range) ws.chosen.add(k);
      ws.selected = r.path;
      ws.changed();
      return;
    }
    if (ev.ctrlKey || ev.metaKey) {
      if (!ws.chosen.size && ws.selected) ws.chosen.add(ws.selected);
      if (ws.chosen.has(r.path)) ws.chosen.delete(r.path);
      else ws.chosen.add(r.path);
      ws.selected = r.path;
      ws.anchor = r.path;
      if (ws.chosen.size === 1) ws.chosen.clear();
      ws.changed();
      return;
    }
    openEntry(r, false);
  };

  /** What several chosen rows can do together. */
  const manyItems = (keys: FileKey[]): MenuEntry[] => {
    const act = topLevel(keys).filter((k) => !fixed(k));
    const n = keys.length;
    return [
      { label: 'Cut', icon: 'scissors', shortcut: 'Mod+X', disabled: !act.length, onSelect: () => putAside(act, true) },
      { label: 'Copy', icon: 'copy', shortcut: 'Mod+C', disabled: !act.length, onSelect: () => putAside(act, false) },
      'sep',
      { label: 'Copy Paths', icon: 'link', onSelect: () => void navigator.clipboard?.writeText(keys.map((k) => splitKey(k).abs).join('\n')).then(() => toast.success(`${n} paths copied.`)) },
      { label: 'Copy Relative Paths', icon: 'link', onSelect: () => void navigator.clipboard?.writeText(keys.map((k) => ws.relLabel(k)).join('\n')).then(() => toast.success(`${n} paths copied.`)) },
      'sep',
      { label: `Move ${act.length} to Trash…`, icon: 'trash', danger: true, shortcut: 'Del', disabled: !act.length, onSelect: () => setTrash(act) },
    ];
  };

  /** Move the dragged rows into dir: asked first unless the owner said not to, then an Undo. */
  const askMove = (sources: FileKey[], dir: FileKey) => {
    const go = movable(sources, dir, fixed);
    if (!go.length) return;
    if (isRootKey(dir)) {
      toast.info(ROOT_FIRST);
      return;
    }
    if (localStorage.getItem(NO_ASK_MOVE) === '1') void doMove(go, dir);
    else {
      setNoAsk(false);
      setMoving({ sources: go, dir });
    }
  };
  const doMove = async (sources: FileKey[], dir: FileKey) => {
    const done = await ws.moveMany(sources, dir);
    if (!done.length) return;
    const what = done.length === 1 ? nameOf(done[0].from) : `${done.length} items`;
    toast.notify('success', `Moved ${what}`, `Into ${ws.relLabel(dir) || nameOf(dir)}.`, {
      label: 'Undo',
      onClick: () => {
        void (async () => {
          for (const m of [...done].reverse()) {
            const back = parentKey(m.from);
            if (back) await ws.moveTo(m.to, joinKey(back, nameOf(m.from)));
          }
        })().catch(failed);
      },
    });
  };

  const items = (path: FileKey, e: ViewTreeEntry | null): MenuEntry[] => {
    const dir = !e || e.dir ? path : (parentKey(path) ?? ws.rootKey);
    const atRoot = isRootKey(dir);
    // a part's own folder (a Root card's top row): no cut, rename or trash from here
    const own = isPartRoot(ws.paths, path);
    const list: MenuEntry[] = [];
    if (e && !e.dir) {
      list.push(
        { label: 'Open', icon: 'file', shortcut: 'Enter', onSelect: () => ws.open(path, { pin: true }) },
        { label: 'Open to the Side', icon: 'layout', onSelect: () => ws.open(path, { pin: true, side: true }) },
        { label: 'Compare with HEAD', icon: 'branch', disabled: !ws.partOf(path)?.gitMark(path), onSelect: () => ws.openDiff(path, 'head') },
        { label: 'Local History', icon: 'history', onSelect: () => ws.openView({ kind: 'history', path }) },
        {
          label: 'Download',
          icon: 'download',
          disabled: e.size > MAX_DOWNLOAD,
          title: e.size > MAX_DOWNLOAD ? 'Larger than 20 MB: copy it with a terminal instead' : 'Save this file on this device',
          onSelect: () => {
            const { machineId, abs } = splitKey(path);
            downloadMachineFile(machineId, abs);
          },
        },
        'sep',
      );
    }
    list.push(
      { label: 'New File…', icon: 'file', disabled: atRoot, title: atRoot ? ROOT_FIRST : undefined, onSelect: () => ws.startInput('file', dir) },
      { label: 'New Folder…', icon: 'folder', disabled: atRoot, title: atRoot ? ROOT_FIRST : undefined, onSelect: () => ws.startInput('folder', dir) },
      // at the root: a terminal at the project root, which reaches every part
      { label: atRoot ? 'Open in Terminal at the Root' : 'Open in Terminal', icon: 'terminal', onSelect: () => onTerminal(dir) },
      'sep',
    );
    if (e && !own) {
      list.push(
        { label: 'Cut', icon: 'scissors', shortcut: 'Mod+X', onSelect: () => putAside([path], true) },
        { label: 'Copy', icon: 'copy', shortcut: 'Mod+C', onSelect: () => putAside([path], false) },
      );
    }
    list.push({ label: 'Paste', icon: 'clipboard', shortcut: 'Mod+V', disabled: atRoot, onSelect: () => void pasteFromMenu(dir).catch(failed) });
    if (e) {
      list.push(
        'sep',
        // the real path on its machine; the relative one as the card shows it ("admin/src/x.ts" in a Root card)
        { label: 'Copy Path', icon: 'link', onSelect: () => void navigator.clipboard?.writeText(splitKey(path).abs).then(() => toast.success('Path copied.')) },
        { label: 'Copy Relative Path', icon: 'link', onSelect: () => void navigator.clipboard?.writeText(ws.relLabel(path)).then(() => toast.success('Path copied.')) },
        { label: 'Ask an Agent About This', icon: 'sparkle', onSelect: () => onAsk(path) },
      );
      if (e.dir ? onAddFolder : onAddFile) {
        list.push(e.dir ? { label: 'Add Folder to Board', icon: 'plus', onSelect: () => onAddFolder?.(path) } : { label: 'Add to Board', icon: 'plus', disabled: e.binary, onSelect: () => onAddFile?.(path) });
      }
      if (!e.dir) list.push({ label: 'Duplicate', icon: 'duplicate', disabled: e.binary, onSelect: () => void ws.duplicate(path).catch((err) => toast.error(String(err))) });
      if (!own) {
        list.push(
          'sep',
          { label: 'Rename…', icon: 'pencil', shortcut: 'F2', onSelect: () => ws.startInput('rename', parentKey(path) ?? ws.rootKey, path) },
          { label: 'Move to Trash…', icon: 'trash', danger: true, shortcut: 'Del', onSelect: () => setTrash([path]) },
        );
      }
    }
    return list;
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const visible = rows.filter((r) => r.kind === 'entry');
    if (!visible.length) return;
    const i = visible.findIndex((r) => r.path === ws.selected);
    const cur = visible[i];
    // Shift with an arrow takes the rows from the anchor; without it, one row
    const select = (r: Row | undefined, extend = false) => {
      if (!r) return;
      if (extend) {
        ws.chosen = new Set(rangeOf(visible.map((v) => v.path), ws.anchor ?? ws.selected, r.path));
        ws.selected = r.path;
      } else ws.chooseOnly(r.path);
      ws.revealTick++;
      ws.changed();
    };
    if (mod(e) && keyLetter(e) === 'a') {
      ws.chosen = new Set(visible.map((v) => v.path));
      if (!ws.selected) ws.selected = visible[0].path;
      ws.changed();
      e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        select(visible[Math.min(i + 1, visible.length - 1)], e.shiftKey);
        break;
      case 'ArrowUp':
        select(visible[Math.max(i - 1, 0)], e.shiftKey);
        break;
      case 'Home':
        select(visible[0]);
        break;
      case 'End':
        select(visible[visible.length - 1]);
        break;
      case 'ArrowRight':
        if (cur?.entry?.dir) {
          if (ws.expanded.has(cur.path)) select(visible[i + 1]);
          else ws.toggleDir(cur.path, true);
        }
        break;
      case 'ArrowLeft':
        if (cur?.entry?.dir && ws.expanded.has(cur.path)) ws.toggleDir(cur.path, false);
        else if (cur) select(visible.find((r) => r.path === parentKey(cur.path)));
        break;
      case 'Enter':
        if (cur) openEntry(cur, true);
        break;
      case ' ':
        if (cur) openEntry(cur, false);
        break;
      case 'F2':
        if (cur && !isPartRoot(ws.paths, cur.path)) ws.startInput('rename', parentKey(cur.path) ?? ws.rootKey, cur.path);
        break;
      case 'Delete': {
        const act = acting();
        if (act.length) setTrash(act);
        break;
      }
      case 'Escape':
        // several chosen: back to one; else a cut is dropped
        if (ws.chosen.size) {
          ws.chosen.clear();
          ws.changed();
          break;
        }
        if (!clip?.cut) return;
        fileClip.set(null);
        break;
      case 'F10':
        if (!e.shiftKey || !cur?.entry) return;
        {
          const box = listRef.current?.querySelector('.wb-row.is-selected')?.getBoundingClientRect();
          setMenu({ x: (box?.left ?? 40) + 24, y: box?.bottom ?? 80, path: cur.path, entry: cur.entry });
        }
        break;
      case 'ContextMenu':
        if (!cur?.entry) return;
        {
          const box = listRef.current?.querySelector('.wb-row.is-selected')?.getBoundingClientRect();
          setMenu({ x: (box?.left ?? 40) + 24, y: box?.bottom ?? 80, path: cur.path, entry: cur.entry });
        }
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const dropTo = (dir: FileKey, e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropOn(null);
    // files from the computer are saved in that folder, as pasted ones are
    if (dragHasFiles(e.dataTransfer)) {
      const files = droppedFiles(e.dataTransfer);
      if (!files.length) return;
      if (isRootKey(dir)) {
        toast.info(ROOT_FIRST);
        return;
      }
      void ws.pasteFiles(dir, files).catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
      return;
    }
    askMove(readDragPaths(e.dataTransfer, asFileKey), dir);
  };
  const stopHoverOpen = () => {
    if (hoverOpen.current) window.clearTimeout(hoverOpen.current.timer);
    hoverOpen.current = null;
  };
  const atRoot = isRootKey(targetDir());
  const partHere = !multi && ws.viewKey !== ws.projectId ? ws.parts[0] : null;

  return (
    <div className="wb-view">
      <header className="wb-view-head">
        <h2 className="truncate" title={`${ws.name}${partHere ? ` · ${partHere.name}` : ''}: ${multi ? 'every part of the project, each a folder' : splitKey(ws.rootKey).abs}`}>
          Project
          {partHere ? ` · ${partHere.name}` : ''}
        </h2>
        <Button size="sm" variant="ghost" iconOnly icon="file" aria-label="New file" title={atRoot ? ROOT_FIRST : 'New file'} disabled={atRoot} onClick={() => ws.startInput('file', targetDir())} />
        <Button size="sm" variant="ghost" iconOnly icon="folder" aria-label="New folder" title={atRoot ? ROOT_FIRST : 'New folder'} disabled={atRoot} onClick={() => ws.startInput('folder', targetDir())} />
        <Button size="sm" variant="ghost" iconOnly icon="refresh" aria-label="Refresh" title="Refresh" onClick={() => ws.refreshTree()} />
        <Button size="sm" variant="ghost" iconOnly icon="chevronUp" aria-label="Collapse folders" title="Collapse folders" onClick={() => ws.collapseAll()} />
        <Button
          size="sm"
          variant={ws.showIgnored ? 'secondary' : 'ghost'}
          iconOnly
          icon="eye"
          aria-label="Show git-ignored files"
          aria-pressed={ws.showIgnored}
          title={ws.showIgnored ? 'Hide git-ignored files' : 'Show git-ignored files'}
          onClick={() => {
            ws.showIgnored = !ws.showIgnored;
            ws.changed();
          }}
        />
      </header>
      <div
        ref={listRef}
        className={`wb-tree nowheel ${dropOn === ws.rootKey ? 'is-drop' : ''}`}
        role="tree"
        aria-label="Project files"
        tabIndex={0}
        onKeyDown={onKey}
        onContextMenu={(e) => {
          if (e.target !== e.currentTarget) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, path: ws.rootKey, entry: null });
        }}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation(); // files dragged over the tree are the tree's, not the board's
          // nothing lands at a Root card's root
          if (!multi) setDropOn(ws.rootKey);
        }}
        onDragLeave={(e) => {
          if (e.target === e.currentTarget) setDropOn(null);
        }}
        onDragEnd={stopHoverOpen}
        onDrop={(e) => {
          stopHoverOpen();
          dropTo(ws.rootKey, e);
        }}
      >
        {rows.map((r) => {
          const style = { '--depth': r.depth } as CSSProperties;
          if (r.kind === 'msg') {
            return (
              <div key={r.key} className={`wb-row-msg ${r.error ? 'is-error' : ''}`} style={style}>
                {r.msg}
              </div>
            );
          }
          if (r.kind === 'input') {
            const isDir = ws.input?.kind === 'folder' || (ws.input?.kind === 'rename' && r.entry?.dir);
            return (
              <div key={r.key} className="wb-row is-input" style={style}>
                <span className="wb-chev" aria-hidden="true" />
                <Icon name={isDir ? 'folder' : 'file'} className="wb-icon" />
                <InlineInput ws={ws} placeholder={ws.input?.kind === 'rename' ? 'New name' : ws.input?.kind === 'folder' ? 'Folder name' : 'File name (a/b.ts makes folders)'} />
              </div>
            );
          }
          const e = r.entry!;
          const open = e.dir && ws.expanded.has(r.path);
          const part = ws.mountedPartOf(r.path);
          const mark = e.dir ? undefined : part?.gitMark(r.path);
          const dirTone = e.dir ? part?.gitDirTone(r.path) : undefined;
          const dim = !!part?.ignored.has(r.path) || e.hidden;
          const focus = ws.selected === r.path;
          const selected = ws.chosen.size ? ws.chosen.has(r.path) : focus;
          const cut = !!clip?.cut && clipped.some((c) => keyUnder(r.path, c));
          const review = e.dir ? undefined : part?.reviewMark(r.path);
          // a Root card's part row: its machine and folder
          const top = e.part ? part : null;
          const remote = !!top && top.machineId !== LOCAL_MACHINE;
          return (
            <div
              key={r.key}
              role="treeitem"
              aria-level={r.depth + 1}
              aria-expanded={e.dir ? open : undefined}
              aria-selected={selected}
              className={`wb-row ${top ? 'is-part' : ''} ${selected ? 'is-selected' : ''} ${focus ? 'is-focus' : ''} ${dim ? 'is-dim' : ''} ${cut ? 'is-cut' : ''} ${mark ? `git-${mark.tone}` : ''} ${dirTone ? `git-${dirTone}` : ''} ${dropOn === r.path ? 'is-drop' : ''}`}
              style={style}
              title={top ? `${top.name}: ${top.root} on ${machineName(top.machineId)}` : ws.label(r.path)}
              draggable={!top}
              onDragStart={(ev) => {
                // a chosen row takes the chosen with it; another row goes alone (and is chosen)
                if (!(ws.chosen.size && ws.chosen.has(r.path))) {
                  ws.chooseOnly(r.path);
                  ws.changed();
                }
                const keys = acting();
                ev.dataTransfer.setData(DRAG_PATHS, JSON.stringify(keys));
                ev.dataTransfer.setData(DRAG_PATH, keys[0] ?? r.path);
                ev.dataTransfer.effectAllowed = 'move';
                if (keys.length > 1) {
                  const ghost = document.createElement('div');
                  ghost.className = 'wb-drag-ghost';
                  ghost.textContent = `${keys.length} items`;
                  document.body.appendChild(ghost);
                  ev.dataTransfer.setDragImage(ghost, 12, 12);
                  window.setTimeout(() => ghost.remove(), 0);
                }
              }}
              onDragOver={(ev) => {
                // a file row stands for its folder: dropping on it moves next to it
                const dir = e.dir ? r.path : (parentKey(r.path) ?? ws.rootKey);
                if (isRootKey(dir) && multi) return;
                ev.preventDefault();
                ev.stopPropagation();
                setDropOn(dir);
                // a closed folder the drag rests on opens
                if (e.dir && !open && hoverOpen.current?.path !== r.path) {
                  stopHoverOpen();
                  hoverOpen.current = { path: r.path, timer: window.setTimeout(() => ws.toggleDir(r.path, true), 700) };
                }
              }}
              onDrop={(ev) => {
                stopHoverOpen();
                dropTo(e.dir ? r.path : (parentKey(r.path) ?? ws.rootKey), ev);
              }}
              onClick={(ev) => clickRow(r, ev)}
              onDoubleClick={() => !e.dir && ws.open(r.path, { pin: true })}
              onContextMenu={(ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                // on one of several chosen: their menu; else this row alone
                if (!(ws.chosen.size > 1 && ws.chosen.has(r.path))) ws.chooseOnly(r.path);
                else ws.selected = r.path;
                ws.changed();
                setMenu({ x: ev.clientX, y: ev.clientY, path: r.path, entry: e });
              }}
            >
              {e.dir ? <Icon name={open ? 'chevronDown' : 'chevronRight'} className="wb-chev" /> : <span className="wb-chev" aria-hidden="true" />}
              <FileIcon name={e.name} dir={e.dir} open={open} />
              <span className="wb-row-name truncate">{e.name}</span>
              {top ? (
                // a part's row: its machine and its git state in two fixed columns, so the rows line up
                <span className="wb-part-end">
                  <span className="wb-part-machine">
                    <Icon name={remote ? 'server' : 'monitor'} />
                    <span className="truncate">{machineName(top.machineId)}</span>
                  </span>
                  <span className={`wb-part-dot ${dirTone ? '' : 'is-none'}`} aria-hidden="true" />
                </span>
              ) : (
                <>
                  {review && <span className="wb-rv-mark" title={`Changed by ${review.join(', ')}. Check it in Review.`} aria-label={`Changed by ${review.join(', ')}`} />}
                  {mark && <span className="wb-row-mark">{mark.letter}</span>}
                  {dirTone && <span className="wb-row-dot" aria-hidden="true" />}
                </>
              )}
            </div>
          );
        })}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label="File actions"
          items={ws.chosen.size > 1 && ws.chosen.has(menu.path) ? manyItems([...ws.chosen]) : items(menu.path, menu.entry)}
          onClose={() => setMenu(null)}
        />
      )}
      {trash && (
        <ConfirmDialog
          title={trash.length === 1 ? `Move ${nameOf(trash[0])} to the trash?` : `Move ${trash.length} items to the trash?`}
          confirmLabel="Move to trash"
          danger
          onClose={() => setTrash(null)}
          onConfirm={async () => {
            if (trash.length === 1) await ws.trash(trash[0]);
            else await ws.trashMany(trash);
          }}
        >
          {trash.length > 1 && <NameList keys={trash} />}
          <p>{trash.length === 1 ? 'It moves' : 'They move'} to the project’s trash folder (.git/nextboard-trash or .nextboard-trash), so you can bring {trash.length === 1 ? 'it' : 'them'} back by hand.</p>
        </ConfirmDialog>
      )}
      {moving && (
        <ConfirmDialog
          title={moving.sources.length === 1 ? `Move ${nameOf(moving.sources[0])} into ${nameOf(moving.dir) || 'the root'}?` : `Move ${moving.sources.length} items into ${nameOf(moving.dir) || 'the root'}?`}
          confirmLabel="Move"
          onClose={() => setMoving(null)}
          onConfirm={async () => {
            if (noAsk) localStorage.setItem(NO_ASK_MOVE, '1');
            await doMove(moving.sources, moving.dir);
          }}
        >
          {moving.sources.length > 1 && <NameList keys={moving.sources} />}
          <p>
            Into <span className="mono">{ws.relLabel(moving.dir) || splitKey(moving.dir).abs}</span>. Open tabs follow the files, and Undo puts them back.
          </p>
          <Checkbox label="Don’t ask again when I drag files" checked={noAsk} onChange={setNoAsk} />
        </ConfirmDialog>
      )}
    </div>
  );
}
