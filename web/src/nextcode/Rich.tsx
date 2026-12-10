// The chat's ways to use what the agent made (DESIGN.md §3.20): Copy, Run in terminal, Preview of a
// dev server, a file's preview (rendered Markdown, a picture, a sandboxed page, highlighted text),
// a picture made large, Open in Code view, and ```mermaid diagrams. One provider per chat holds
// where the console works (NcPlace), what its host can do (NcHost: a board or the Code view) and
// the open preview; rendered Markdown reaches it through one click handler (data-nc-act).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { api, errorMessage, fsRawUrl } from '../api';
import { useHighlighter, useMarkdown } from '../board/lazy';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { copyText } from '../lib/clipboard';
import { copyAndTell, registerContextMenu, selectionIn } from '../lib/contextmenu';
import { onDownloadClick } from '../lib/download';
import { projectParts } from '../lib/parts';
import { useTheme } from '../lib/theme';
import type { Project, Session } from '../lib/types';
import { orchStore } from '../orch/store';
import { fileKind, isImagePath, resolvePath } from './rich';

// ---- where the console works ----

export interface Located {
  machineId: string;
  path: string;
  /** The part holding it, when it is in one of the project's. */
  partId?: string;
}

export interface ChatPlace {
  sessionId: string;
  /** The console's folder as its agent sees it. */
  cwd: string;
  /** The home folder of the machine it works on, for "~/…". */
  home: string;
  /** Where an absolute or relative path the agent wrote is: its machine, real path and part. */
  locate: (p: string) => Located;
}

/** What the place around the chat can do: a board adds cards, the Code view opens tabs. */
export interface ChatHost {
  /** Opens a shell where the console works, with `text` typed in but not run. */
  runInTerminal?: (text: string) => void;
  /** Shows a dev server's address in a web tile, or a browser tab of the Code view. */
  previewUrl?: (url: string) => void;
}

export const NcHost = createContext<ChatHost | null>(null);

/** The Code view's ways for any of its chats (CodeStudio.tsx): RichScope binds them to the chat's console. */
export interface ViewHost {
  runInTerminal: (text: string, s: Session) => void;
  previewUrl: (url: string, s: Session) => void;
}
export const NcViewHost = createContext<ViewHost | null>(null);
export const NcPlace = createContext<ChatPlace | null>(null);

/** The place of a console: its machine and folder, and for a root console the parts behind its folder. */
export function placeOf(s: Session | undefined, project: Project | undefined, home: string): ChatPlace | null {
  if (!s) return null;
  const machineId = s.remoteMachineId || s.machineId || 'local';
  const cwd = s.remoteCwd || s.cwd || '';
  const parts = project ? projectParts(project) : [];
  const rootDir = s.root ? s.cwd.replace(/\/+$/, '') : '';
  const partOf = (abs: string, m: string) => {
    let best: { id: string; len: number } | undefined;
    for (const pt of parts) {
      const base = pt.path.replace(/\/+$/, '');
      if ((pt.machineId || 'local') === m && (abs === base || abs.startsWith(`${base}/`)) && (!best || base.length > best.len)) best = { id: pt.id, len: base.length };
    }
    return best?.id;
  };
  return {
    sessionId: s.id,
    cwd,
    home,
    locate: (p) => {
      const abs = resolvePath(cwd, p, home);
      // a root console's folder holds a link (or a note folder) per part, by the part's name
      if (rootDir && abs.startsWith(`${rootDir}/`)) {
        const rest = abs.slice(rootDir.length + 1);
        const name = rest.split('/')[0];
        const pt = parts.find((x) => x.name === name);
        if (pt) {
          const tail = rest.slice(name.length);
          return { machineId: pt.machineId || 'local', path: `${pt.path.replace(/\/+$/, '')}${tail}`, partId: pt.id };
        }
      }
      return { machineId, path: abs, partId: partOf(abs, machineId) };
    },
  };
}

// ---- what is open ----

/** A picture of the chat, for the lightbox. */
export interface Pic {
  src: string;
  name: string;
  download?: string;
}

type Opened = { t: 'file'; at: Located; line: number; title?: string } | { t: 'image'; pics: Pic[]; index: number } | null;

/**
 * The pictures of the chat around `from`, in the order they show (thumbnails and pictures in
 * replies carry data-nc-pic), and where `src` is among them: the lightbox steps through them.
 */
function galleryAround(from: Element | null | undefined, pic: Pic): { pics: Pic[]; index: number } {
  const root = from?.closest('.nc-chat');
  const pics: Pic[] = [];
  for (const n of root ? Array.from(root.querySelectorAll<HTMLElement>('[data-nc-pic]')) : []) {
    const src = n.dataset.src;
    if (src && !pics.some((p) => p.src === src)) pics.push({ src, name: n.dataset.name || 'Picture', download: n.dataset.download || undefined });
  }
  const index = pics.findIndex((p) => p.src === pic.src);
  return index < 0 ? { pics: [pic], index: 0 } : { pics, index };
}

interface RichApi {
  openFile: (path: string, line?: number) => void;
  openLocated: (at: Located, line?: number) => void;
  openImage: (pic: Pic, from?: Element | null) => void;
  openInCode: (at: Located, line?: number) => void;
  /** The click handler of rendered Markdown. */
  onClick: (e: MouseEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

const Rich = createContext<RichApi | null>(null);

export function useRich(): RichApi | null {
  return useContext(Rich);
}

/** "Copied" on a button for a moment. */
function flashCopied(btn: HTMLElement) {
  btn.classList.add('is-copied');
  const label = btn.querySelector('span');
  const was = label?.textContent;
  if (label) label.textContent = 'Copied';
  window.setTimeout(() => {
    btn.classList.remove('is-copied');
    if (label && was) label.textContent = was;
  }, 2000);
}

export async function copyAndSay(text: string, btn?: HTMLElement | null) {
  const ok = await copyText(text);
  if (!ok) {
    toast.error('Could not copy: the browser did not allow it.');
    return false;
  }
  if (btn) flashCopied(btn);
  else toast.success('Copied.');
  return true;
}

/** The text of a fenced block (Rich.tsx shows it; rich.ts made its head). */
const blockText = (box: Element) => box.querySelector('pre code')?.textContent ?? box.querySelector('pre')?.textContent ?? '';

// a fenced block's right-click menu: its own Run button is reused
registerContextMenu('.nc-code', ({ target }) => {
  const box = target.closest<HTMLElement>('.nc-code');
  if (!box) return null;
  const code = blockText(box).replace(/\n$/, '');
  const selected = selectionIn(box);
  const run = box.querySelector<HTMLElement>('[data-nc-act="run"]');
  return {
    label: 'Code block',
    items: [
      ...(selected ? [{ label: 'Copy selection', icon: 'copy' as const, shortcut: 'Mod+C', onSelect: () => void copyAndTell(selected) }] : []),
      { label: 'Copy code', icon: 'copy', onSelect: () => void copyAndTell(code) },
      { label: 'Copy as Markdown block', icon: 'markdown', onSelect: () => void copyAndTell(`\`\`\`${box.dataset.lang ?? ''}\n${code}\n\`\`\``) },
      ...(run ? ['sep' as const, { label: 'Run in terminal', icon: 'terminal' as const, onSelect: () => run.click() }] : []),
    ],
  };
});

/** Opens a file in the Code view: the editor card of the board, or the Code view's own editor. */
export function openInCodeView(at: Located, line?: number) {
  orchStore.runUiActions([{ action: 'openFile', path: at.path, line: line || undefined, part: at.partId }]);
}

export function RichProvider({ children }: { children: ReactNode }) {
  const place = useContext(NcPlace);
  const host = useContext(NcHost);
  const [opened, setOpened] = useState<Opened>(null);

  const api2 = useMemo<RichApi>(() => {
    const openLocated = (at: Located, line = 0) => setOpened({ t: 'file', at, line });
    const openFile = (path: string, line = 0) => {
      if (!place) return;
      openLocated(place.locate(path), line);
    };
    const run = (text: string) => {
      if (!text.trim()) return;
      if (host?.runInTerminal) host.runInTerminal(text);
      else void copyAndSay(text).then((ok) => ok && toast.info('Copied: paste it into a terminal of this project.'));
    };
    const preview = (url: string) => {
      if (host?.previewUrl) host.previewUrl(url);
      else window.open(url, '_blank', 'noopener,noreferrer');
    };
    const act = (el: HTMLElement) => {
      const what = el.dataset.ncAct;
      const box = el.closest('.nc-code');
      switch (what) {
        case 'copy':
          if (box) void copyAndSay(blockText(box), el);
          return true;
        case 'run':
          if (box) run(blockText(box));
          return true;
        case 'mermaid-diagram':
        case 'mermaid-source': {
          if (!box) return true;
          const source = what === 'mermaid-source';
          box.classList.toggle('is-source', source);
          const pre = box.querySelector('pre');
          if (pre) pre.hidden = !source;
          box.querySelectorAll('.nc-code-tab').forEach((b) => {
            const on = (b as HTMLElement).dataset.ncAct === what;
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-pressed', String(on));
          });
          return true;
        }
        case 'preview-url':
          if (el.dataset.url) preview(el.dataset.url);
          return true;
        case 'image': {
          const img = el as HTMLImageElement;
          setOpened({ t: 'image', ...galleryAround(el, { src: img.dataset.src || img.currentSrc || img.src, name: img.alt || 'Picture' }) });
          return true;
        }
        default:
          return false;
      }
    };
    const handle = (target: EventTarget | null, prevent: () => void) => {
      const el = target instanceof Element ? target : null;
      if (!el) return;
      const actor = el.closest<HTMLElement>('[data-nc-act]');
      if (actor && act(actor)) {
        prevent();
        return;
      }
      const path = el.closest<HTMLElement>('[data-nc-path]');
      if (path?.dataset.ncPath) {
        prevent();
        openFile(path.dataset.ncPath, Number(path.dataset.ncLine) || 0);
      }
    };
    return {
      openFile,
      openLocated,
      openImage: (pic, from) => setOpened({ t: 'image', ...galleryAround(from, pic) }),
      openInCode: openInCodeView,
      onClick: (e) => handle(e.target, () => e.preventDefault()),
      onKeyDown: (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const el = e.target instanceof HTMLElement ? e.target : null;
        // buttons click themselves; a path in code or a picture is a button by role only
        if (!el || el.tagName === 'BUTTON' || el.tagName === 'A') return;
        if (!el.dataset.ncPath && el.dataset.ncAct !== 'image') return;
        handle(el, () => e.preventDefault());
      },
    };
  }, [place, host]);

  return (
    <Rich.Provider value={api2}>
      {children}
      {opened?.t === 'file' && <FilePreview at={opened.at} line={opened.line} onClose={() => setOpened(null)} />}
      {opened?.t === 'image' && <Lightbox pics={opened.pics} start={opened.index} onClose={() => setOpened(null)} />}
    </Rich.Provider>
  );
}

// ---- mermaid ----

let mermaidLoad: Promise<typeof import('mermaid').default> | null = null;
let mermaidTheme = '';
let mermaidSeq = 0;

async function mermaidFor(theme: string) {
  if (!mermaidLoad) mermaidLoad = import('mermaid').then((m) => m.default);
  const m = await mermaidLoad;
  if (mermaidTheme !== theme) {
    m.initialize({ startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'neutral', fontFamily: 'inherit' });
    mermaidTheme = theme;
  }
  return m;
}

/** Draws the ```mermaid blocks under `ref` that are not drawn yet (or were drawn for the other theme). */
export function useMermaid(ref: RefObject<HTMLElement | null>, html: string) {
  const { theme } = useTheme();
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const boxes = Array.from(root.querySelectorAll<HTMLElement>('.nc-code.is-mermaid')).filter((b) => b.dataset.drawn !== theme);
    if (!boxes.length) return;
    let alive = true;
    void (async () => {
      let m: Awaited<ReturnType<typeof mermaidFor>>;
      try {
        m = await mermaidFor(theme);
      } catch {
        return;
      }
      for (const box of boxes) {
        if (!alive) return;
        const out = box.querySelector<HTMLElement>('.nc-mermaid');
        const src = blockText(box);
        if (!out || !src.trim()) continue;
        try {
          const { svg } = await m.render(`nc-mermaid-${++mermaidSeq}`, src);
          if (!alive) return;
          out.innerHTML = svg;
          box.dataset.drawn = theme;
        } catch (err) {
          out.textContent = `This diagram could not be drawn: ${err instanceof Error ? err.message.split('\n')[0] : 'a syntax error'}. Its source is under Source.`;
          out.classList.add('is-error');
          box.dataset.drawn = theme;
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [ref, html, theme]);
}

// ---- a file's preview ----

const MAX_READ = 2 << 20;

function useFileText(at: Located, wanted: boolean) {
  const [state, setState] = useState<{ text: string; truncated: boolean; error: string; loading: boolean }>({ text: '', truncated: false, error: '', loading: wanted });
  useEffect(() => {
    if (!wanted) return;
    const ctl = new AbortController();
    setState({ text: '', truncated: false, error: '', loading: true });
    api
      .fsRead(at.machineId, at.path, MAX_READ, ctl.signal)
      .then((r) => setState({ text: r.binary ? '' : r.content, truncated: r.truncated, error: r.binary ? 'This file is not text.' : '', loading: false }))
      .catch((err) => {
        if (ctl.signal.aborted) return;
        setState({ text: '', truncated: false, error: errorMessage(err), loading: false });
      });
    return () => ctl.abort();
  }, [at.machineId, at.path, wanted]);
  return state;
}

const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1) || p;
const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

/** Highlighted lines with their numbers; `line` is marked and scrolled to. */
export function CodeLines({ text, path, line = 0, start = 1 }: { text: string; path: string; line?: number; start?: number }) {
  const hl = useHighlighter();
  const html = useMemo(() => {
    const out = hl?.highlight(text, path)?.html;
    return out ?? null;
  }, [hl, text, path]);
  const lines = useMemo(() => splitLines(html ?? escapeHtml(text)), [html, text]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!line) return;
    ref.current?.querySelector('.is-hl')?.scrollIntoView({ block: 'center' });
  }, [line, lines.length]);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return (
    <div className="nc-lines hljs" ref={ref}>
      {lines.map((l, i) => (
        <div key={i} className={`nc-line ${start + i === line ? 'is-hl' : ''}`}>
          <span className="nc-ln">{start + i}</span>
          {/* eslint-disable-next-line react/no-danger -- highlight.js output: escaped text in spans */}
          <span className="nc-lt" dangerouslySetInnerHTML={{ __html: l || ' ' }} />
        </div>
      ))}
    </div>
  );
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Highlighted HTML by line: a span open across lines (a block comment) is closed at each line's end and opened again on the next. */
function splitLines(html: string): string[] {
  const out: string[] = [];
  const open: string[] = [];
  for (const raw of html.split('\n')) {
    const prefix = open.join('');
    for (const m of raw.matchAll(/<span[^>]*>|<\/span>/g)) {
      if (m[0] === '</span>') open.pop();
      else open.push(m[0]);
    }
    out.push(prefix + raw + '</span>'.repeat(open.length));
  }
  return out;
}

/** Rendered Markdown of a file, its pictures read from beside it. */
export function FileMarkdown({ text, at }: { text: string; at: Located }) {
  const md = useMarkdown();
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    if (!md) return '';
    const dir = dirOf(at.path);
    return md.renderMarkdown(text, (src) => {
      if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return null;
      let p = src;
      try {
        p = decodeURI(src);
      } catch {
        /* as written */
      }
      return fsRawUrl(at.machineId, resolvePath(dir, p.split(/[?#]/)[0]));
    });
  }, [md, text, at.machineId, at.path]);
  useMermaid(ref, html);
  if (!md) return <pre className="nc-file-plain">{text}</pre>;
  // eslint-disable-next-line react/no-danger -- sanitised by renderMarkdown
  return <div ref={ref} className="nc-md nc-file-md" dangerouslySetInnerHTML={{ __html: html }} />;
}

function FilePreview({ at, line, onClose }: { at: Located; line: number; onClose: () => void }) {
  const kind = fileKind(at.path);
  const textual = kind === 'markdown' || kind === 'html' || kind === 'text';
  const file = useFileText(at, textual);
  const [source, setSource] = useState(kind === 'text');
  const raw = fsRawUrl(at.machineId, at.path);
  const name = nameOf(at.path);
  const copy = (e: MouseEvent<HTMLButtonElement>) => void copyAndSay(file.text, e.currentTarget);
  const canSwitch = kind === 'markdown' || kind === 'html';
  return (
    <Modal
      title={name}
      icon={isImagePath(at.path) ? 'image' : 'file'}
      size="lg"
      className="nc-preview"
      onClose={onClose}
      actions={
        canSwitch ? (
          <div className="segmented sm" role="radiogroup" aria-label="Show">
            <button type="button" role="radio" className="segmented-item" aria-checked={!source} onClick={() => setSource(false)}>
              Preview
            </button>
            <button type="button" role="radio" className="segmented-item" aria-checked={source} onClick={() => setSource(true)}>
              Source
            </button>
          </div>
        ) : undefined
      }
      help={<span className="nc-preview-path mono" title={at.path}>{at.path}</span>}
      footer={
        <>
          {textual && (
            <Button size="sm" variant="secondary" icon="copy" disabled={!file.text} onClick={copy}>
              Copy
            </Button>
          )}
          <a className="btn btn-secondary btn-sm" href={`${raw}&download=1`} download={name} onClick={onDownloadClick}>
            <Icon name="download" />
            Download
          </a>
          <Button
            size="sm"
            variant="primary"
            icon="code"
            onClick={() => {
              openInCodeView(at, line);
              onClose();
            }}
          >
            Open in Code view
          </Button>
        </>
      }
    >
      <div className={`nc-preview-body is-${kind}`}>
        {kind === 'image' || kind === 'svg' ? (
          <img className="nc-preview-img" src={raw} alt={name} />
        ) : kind === 'pdf' ? (
          <p className="nc-quiet">A PDF opens with Download.</p>
        ) : file.loading ? (
          <p className="nc-quiet">
            <span className="spinner" aria-hidden="true" /> Reading {name}…
          </p>
        ) : file.error ? (
          <p className="nc-quiet" role="alert">
            Could not read {at.path}: {file.error}
          </p>
        ) : kind === 'html' && !source ? (
          <iframe className="nc-preview-frame" title={`${name}: the page, without its scripts`} src={raw} sandbox="" referrerPolicy="no-referrer" />
        ) : kind === 'markdown' && !source ? (
          <FileMarkdown text={file.text} at={at} />
        ) : (
          <CodeLines text={file.text} path={at.path} line={line} />
        )}
        {file.truncated && <p className="nc-quiet">Only the first 2 MB is shown. Open it in the Code view for all of it.</p>}
      </div>
    </Modal>
  );
}

// ---- a picture made large ----

function Lightbox({ pics, start, onClose }: { pics: Pic[]; start: number; onClose: () => void }) {
  const [i, setI] = useState(start);
  const [full, setFull] = useState(false);
  const [size, setSize] = useState('');
  const pic = pics[i] ?? pics[0];
  const many = pics.length > 1;
  const go = useCallback((d: number) => {
    setI((x) => (x + d + pics.length) % pics.length);
    setSize('');
  }, [pics.length]);
  // the arrows step through the chat's pictures
  useEffect(() => {
    if (!many) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        go(e.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    // captured, as the dialog keeps keys from going further
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [many, go]);
  return (
    <Modal
      title={pic.name}
      icon="image"
      size="lg"
      className={`nc-lightbox ${full ? 'is-full' : ''}`}
      onClose={onClose}
      help={[size, many ? `${i + 1} / ${pics.length}` : ''].filter(Boolean).join(' · ')}
      footer={
        <>
          <Button size="sm" variant="secondary" icon={full ? 'fit' : 'fullscreen'} onClick={() => setFull(!full)}>
            {full ? 'Fit' : 'Actual size'}
          </Button>
          <a className="btn btn-secondary btn-sm" href={pic.download ?? pic.src} download={pic.name} onClick={onDownloadClick}>
            <Icon name="download" />
            Download
          </a>
        </>
      }
    >
      <div className="nc-lightbox-body">
        <img key={pic.src} src={pic.src} alt={pic.name} onLoad={(e) => setSize(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)} />
        {many && (
          <>
            <button type="button" className="nc-lb-nav is-prev" aria-label="Previous picture" title="Previous picture (←)" onClick={() => go(-1)}>
              <Icon name="chevronLeft" />
            </button>
            <button type="button" className="nc-lb-nav is-next" aria-label="Next picture" title="Next picture (→)" onClick={() => go(1)}>
              <Icon name="chevronRight" />
            </button>
          </>
        )}
      </div>
      {many && (
        <div className="nc-lb-strip" role="group" aria-label="Pictures of this chat">
          {pics.map((p, n) => (
            <button key={p.src} type="button" className={`nc-lb-s ${n === i ? 'is-on' : ''}`} aria-label={p.name} aria-current={n === i ? 'true' : undefined} onClick={() => { setI(n); setSize(''); }}>
              <img src={p.src} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}

/** A picture smaller than its box, or a drawing, is shown whole on the checkerboard instead of cut to fill it. */
export function fitsWhole(img: HTMLImageElement): boolean {
  const box = img.getBoundingClientRect();
  return /\.svg(\?|$)|^data:image\/svg/i.test(img.currentSrc || img.src) || (img.naturalWidth <= box.width && img.naturalHeight <= box.height);
}

/** A picture in the chat: a small square thumbnail, cut to its middle, that opens large. */
export function Thumb({ src, name, download, className = '' }: { src: string; name: string; download?: string; className?: string }) {
  const rich = useRich();
  const [broken, setBroken] = useState(false);
  const [fit, setFit] = useState(false);
  const [dims, setDims] = useState('');
  if (broken) {
    return (
      <span className={`nc-thumb is-broken ${className}`} title={`${name}: could not be shown`}>
        <Icon name="image" />
        <span>{name}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`nc-thumb ${fit ? 'is-fit' : ''} ${className}`}
      title={`${name}: show it large`}
      aria-label={`${name}: show it large`}
      data-nc-pic=""
      data-src={src}
      data-name={name}
      data-download={download}
      onClick={(e) => rich?.openImage({ src, name, download }, e.currentTarget)}
    >
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={() => setBroken(true)}
        onLoad={(e) => {
          setFit(fitsWhole(e.currentTarget));
          setDims(`${e.currentTarget.naturalWidth}×${e.currentTarget.naturalHeight}`);
        }}
      />
      <span className="nc-thumb-meta" aria-hidden="true">
        <b>{name}</b>
        {dims && <span>{dims}</span>}
      </span>
      <span className="nc-thumb-zoom" aria-hidden="true">
        <Icon name="fullscreen" />
      </span>
    </button>
  );
}

/** Thumbnails in a row: one large, several smaller; past four, the fourth says how many more (the lightbox has them all). */
export function Thumbs({ pics, className = '' }: { pics: Pic[]; className?: string }) {
  if (!pics.length) return null;
  const many = pics.length > 1;
  const cut = pics.length > 4;
  const shown = cut ? pics.slice(0, 4) : pics;
  return (
    <div className={`nc-pics ${many ? 'is-many' : 'is-one'} ${className}`}>
      {shown.map((p, n) => (
        <span key={p.src} className="nc-pic">
          <Thumb src={p.src} name={p.name} download={p.download} />
          {cut && n === 3 && (
            <span className="nc-pics-more" aria-hidden="true">
              +{pics.length - 3}
            </span>
          )}
        </span>
      ))}
      {/* the rest are in the lightbox's row */}
      {cut && pics.slice(4).map((p) => <span key={p.src} hidden data-nc-pic="" data-src={p.src} data-name={p.name} data-download={p.download} />)}
    </div>
  );
}
