// The entries of a NextCode chat: the owner's messages, the agent's Markdown, folded thinking,
// tool calls (a row for small tools, a diff for file edits, the command and the end of its output
// for Bash, a group for a sub-agent's work), the agent's questions with the owner's answers, its
// plans with the owner's decisions, errors and notices, and what is being streamed.

import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { api, fsRawUrl } from '../api';
import { useHighlighter, useMarkdown } from '../board/lazy';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { onDownloadClick } from '../lib/download';
import { messageItems, plainText, quoteInto, useContextMenu } from '../lib/contextmenu';
import { formatDateTime } from '../lib/format';
import { navigate } from '../lib/router';
import { splitAttachedLine } from './attach';
import { SentFiles } from './ChatAttachments';
import { hunks, toolDiff, type Diff } from './diff';
import { approvedIn, isLoginError, loginHelp } from './format';
import { NEXTCODE_AGENTS_TOOL, type Stream } from './reducer';
import { splitBlocks, useSmoothText } from './smooth';
import { answerLines, answerTime, inputOf, inputText, planOf, planTitle, questionsOf, tail, todosOf, toolArg, toolIcon, toolLabel, toolLook, toolMeta, toolPath } from './tools';
import { copyAndSay, CodeLines, FileMarkdown, fitsWhole, NcPlace, Thumb, Thumbs, useMermaid, useRich, type ChatPlace, type Located, type Pic } from './Rich';
import { enhanceHtml, fileKind, isImagePath } from './rich';
import { isSubAgentCard, subAgentInfo } from './subagents';
import { ChatRequests, SubAgentFocus, SubAgentHead, SubAgentsSummary, useTick } from './SubAgents';
import type { Item, Tool } from './types';

/**
 * The sub-agents' items and open streams by their tool call (reducer.ts groupItems/groupStreams).
 * Only a sub-agent's group reads them, so the other entries are not drawn again while a reply
 * streams.
 */
export const ChildItems = createContext<Map<string, Item[]>>(new Map());
export const ChildStreams = createContext<Map<string, Stream[]>>(new Map());

/**
 * What the console runs on, for what an error says: its engine ("claude" | "codex" | "api") and
 * whether an API provider runs it instead of a login (always so on the API engine).
 */
export const ChatAccount = createContext<{ engine: string; onProvider: boolean; signIn?: () => void }>({ engine: '', onProvider: false });

/** The ids of the question tool calls (AskUserQuestion) loaded: an answer to one of them shows only the reply. */
export const AskedShown = createContext<Set<string>>(new Set());

/** The tool the agents ask the owner with; Codex's questions come in its shape too. */
export const ASK_TOOL = 'AskUserQuestion';
/** The tool an agent in plan mode gives its plan with, for the owner to approve. */
const PLAN_TOOL = 'ExitPlanMode';
const NO_ITEMS: Item[] = [];
const NO_STREAMS: Stream[] = [];

/** The caret goes inside the last element, at the end of the text. */
function withCaret(html: string): string {
  const caret = '<span class="nc-caret" aria-hidden="true"></span>';
  const m = /((?:<\/[a-z0-9]+>\s*)+)$/i.exec(html);
  return m ? html.slice(0, m.index) + caret + m[1] : html + caret;
}

/** Each table in a frame of its own, the chat's width, that scrolls sideways when the table is wider. */
function framedTables(html: string): string {
  return html.replace(/<table>/g, '<div class="nc-table"><table>').replace(/<\/table>/g, '</table></div>');
}

/** A picture the agent's Markdown shows: a file of its machine (relative to its folder), never the internet. */
function imagesOf(place: ChatPlace | null) {
  return (src: string): string | null => {
    if (!place || /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//')) return null;
    let p = src;
    try {
      p = decodeURI(src);
    } catch {
      /* as written */
    }
    const at = place.locate(p.split(/[?#]/)[0]);
    return fsRawUrl(at.machineId, at.path);
  };
}

/** The agent's Markdown as the chat shows it: tables framed, code blocks with their head, paths and pictures to open (rich.ts). */
function useRendered(src: string, caret: boolean): string | null {
  const md = useMarkdown();
  const hl = useHighlighter();
  const place = useContext(NcPlace);
  return useMemo(() => {
    if (!md) return null;
    const out = framedTables(enhanceHtml(md.renderMarkdown(src, imagesOf(place)), { highlight: hl ? (code, lang) => hl.highlightNamed(code, lang) : undefined }));
    return caret ? withCaret(out) : out;
  }, [md, hl, place, src, caret]);
}

/** A picture in a reply smaller than its square, or a drawing, shows whole instead of cut (as Thumb does). */
function useFitPictures(ref: RefObject<HTMLElement | null>, html: string | null) {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const mark = (img: HTMLImageElement) => img.classList.toggle('is-fit', fitsWhole(img));
    const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img.nc-img'));
    for (const img of imgs) {
      if (img.complete && img.naturalWidth) mark(img);
      else img.addEventListener('load', () => mark(img), { once: true });
    }
  }, [ref, html]);
}

/** The agent's Markdown (rendered once the renderer has loaded; the text alone until then). */
export function Markdown({ text, caret = false, className = '' }: { text: string; caret?: boolean; className?: string }) {
  const html = useRendered(text, caret);
  const rich = useRich();
  const ref = useRef<HTMLDivElement>(null);
  useMermaid(ref, caret ? '' : (html ?? ''));
  useFitPictures(ref, html);
  if (html === null) {
    return (
      <div className={`nc-md is-plain ${className}`}>
        {text}
        {caret && <span className="nc-caret" aria-hidden="true" />}
      </div>
    );
  }
  // eslint-disable-next-line react/no-danger -- sanitised by renderMarkdown
  return <div ref={ref} className={`nc-md ${className}`} onClick={rich?.onClick} onKeyDown={rich?.onKeyDown} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** One block of a reply being written (smooth.ts splitBlocks): drawn again only when it changes. */
const MdBlock = memo(function MdBlock({ src, caret }: { src: string; caret: boolean }) {
  const html = useRendered(src, caret) ?? '';
  const ref = useRef<HTMLDivElement>(null);
  // a diagram is drawn once its block is done
  useMermaid(ref, caret ? '' : html);
  useFitPictures(ref, html);
  // eslint-disable-next-line react/no-danger -- sanitised by renderMarkdown
  return <div ref={ref} className="nc-md-block" dangerouslySetInnerHTML={{ __html: html }} />;
});

/**
 * Markdown that is still being written: the blocks that are done keep what they were drawn as,
 * and only the last one is rendered again as text comes, however long the reply grows.
 */
function GrowingMarkdown({ text, caret, className = '' }: { text: string; caret: boolean; className?: string }) {
  const md = useMarkdown();
  const rich = useRich();
  const { done, tail } = useMemo(() => splitBlocks(text), [text]);
  if (!md) return <Markdown text={text} caret={caret} className={className} />;
  return (
    <div className={`nc-md ${className}`} onClick={rich?.onClick} onKeyDown={rich?.onKeyDown}>
      {done.map((src, i) => (
        <MdBlock key={i} src={src} caret={false} />
      ))}
      <MdBlock key={done.length} src={tail} caret={caret} />
    </div>
  );
}

/**
 * The agent's reply when it is complete. Its streamed block may not all be shown yet (smooth.ts):
 * the rest is shown on from there, then the whole reply is rendered as one.
 */
function ReplyText({ item, className }: { item: Item; className: string }) {
  const text = item.text ?? '';
  const shown = useSmoothText(text, false, item.stream);
  if (shown.length < text.length) return <GrowingMarkdown text={shown} caret className={className} />;
  return <Markdown text={text} className={className} />;
}

/** The mark of NextCode: NextBoard's monochrome "N›" with the agent's violet dot. */
export function NcMark({ small = false }: { small?: boolean }) {
  return (
    <span className={`nc-mark ${small ? 'is-sm' : ''}`} aria-hidden="true">
      N›
    </span>
  );
}

/** Longer than this, the owner's message starts folded. */
const FOLD = 600;

/** A message's right-click menu: copy, quote in the reply box, select. */
function useMessageMenu(ref: RefObject<HTMLElement | null>, label: string, text: string, markdown?: string) {
  useContextMenu(ref, () => {
    const el = ref.current;
    if (!el) return null;
    const body = el.querySelector<HTMLElement>('.nc-md, .nc-me-text') ?? el;
    const box = el.closest('.nc-chat')?.querySelector<HTMLTextAreaElement>('textarea.nc-input');
    return { label, items: messageItems(body, { text: markdown === undefined ? text : plainText(body), markdown, quote: box && !box.disabled ? (t) => quoteInto(box, t) : undefined }) };
  });
}

function UserMessage({ item }: { item: Item }) {
  // the files that went with it: chips, not their paths
  const { text, files } = useMemo(() => splitAttachedLine(item.text ?? ''), [item.text]);
  const long = text.length > FOLD;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useMessageMenu(ref, 'Your message', text);
  return (
    <div className="nc-me" ref={ref} title={formatDateTime(item.at)}>
      {text && <span className={`nc-me-text ${long && !open ? 'is-folded' : ''}`}>{text}</span>}
      {long && (
        <button type="button" className="link-btn nc-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
      {files.length > 0 && <SentFiles files={files} />}
    </div>
  );
}

function Thinking({ text, live = false }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const label = live ? 'Thinking…' : 'Thought';
  if (!text.trim()) {
    return (
      <div className="nc-thought">
        <Icon name="brain" />
        <span>{label}</span>
        {live && <span className="nc-dots" aria-hidden="true" />}
      </div>
    );
  }
  return (
    <div className={`nc-thought-wrap ${open ? 'is-open' : ''}`}>
      <button type="button" className="nc-thought" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="brain" />
        <span>{label}</span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} className="nc-chev" />
      </button>
      {open && <div className="nc-thought-text">{text}</div>}
    </div>
  );
}

function ErrorItem({ text }: { text: string }) {
  const account = useContext(ChatAccount);
  // on an API provider there is no login to sign in to: the provider's key was refused
  const help = isLoginError(text) ? loginHelp(account.engine, account.onProvider) : null;
  return (
    <div className="nc-err" role="alert">
      <strong>{help ? help.title : 'Something went wrong'}</strong>
      <span className="nc-err-text">{text}</span>
      {help && (
        <>
          <span className="nc-err-hint">{help.hint}</span>
          <span className="nc-err-actions">
            <Button size="sm" variant="primary" onClick={() => (account.signIn && !account.onProvider ? account.signIn() : navigate(help.to))}>
              {help.action}
            </Button>
          </span>
        </>
      )}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { error: 'error', denied: 'denied', stopped: 'stopped' };

/** The right end of a tool's head: a spinner while it runs, what it gave, or how it ended. */
function ToolState({ tool, waiting, done }: { tool: Tool; waiting: boolean; done?: ReactNode }) {
  if (tool.status === 'running') {
    return waiting ? (
      <span className="nc-tstate is-needs">needs you</span>
    ) : (
      <span className="nc-tstate">
        <span className="spinner nc-spin" aria-label="Running" />
      </span>
    );
  }
  if (tool.status !== 'done') return <span className={`nc-tstate is-${tool.status}`}>{STATUS_LABEL[tool.status] ?? tool.status}</span>;
  return done ? <span className="nc-tstate is-done">{done}</span> : null;
}

function DiffStat({ diff }: { diff: Diff }) {
  return (
    <>
      <span className="nc-add">+{diff.added}</span> <span className="nc-del">−{diff.removed}</span>
    </>
  );
}

/** Lines of a diff shown before "Show all". */
const DIFF_LINES = 14;

export function DiffBody({ diff }: { diff: Diff }) {
  const [all, setAll] = useState(false);
  const shown = useMemo(() => hunks(diff.lines), [diff]);
  const cut = !all && shown.length > DIFF_LINES;
  const list = cut ? shown.slice(0, DIFF_LINES) : shown;
  if (!shown.length) return <div className="nc-tbody nc-quiet">No change in the text.</div>;
  return (
    <div className="nc-tbody nc-diff">
      {list.map((l, i) =>
        l === null ? (
          <span key={i} className="nc-gap">
            ⋯
          </span>
        ) : (
          <span key={i} className={l.op === '+' ? 'nc-dadd' : l.op === '-' ? 'nc-ddel' : 'nc-dctx'}>
            {l.op === ' ' ? ' ' : l.op === '-' ? '−' : '+'} {l.text || ' '}
          </span>
        ),
      )}
      {cut && (
        <button type="button" className="link-btn nc-more" onClick={() => setAll(true)}>
          Show all {shown.length} lines
        </button>
      )}
    </div>
  );
}

/** Lines of a command's output shown before "Show all". */
const TAIL = 8;

function Output({ text, error = false, lines = TAIL }: { text: string; error?: boolean; lines?: number }) {
  const [all, setAll] = useState(false);
  const t = useMemo(() => tail(text, lines), [text, lines]);
  if (!text.trim()) return null;
  return (
    <div className={`nc-out ${error ? 'is-error' : ''}`}>
      <button type="button" className="nc-out-copy" title="Copy all of the output" aria-label="Copy the output" onClick={(e) => void copyAndSay(text, e.currentTarget)}>
        <Icon name="copy" />
        <span>Copy output</span>
      </button>
      {!all && t.cut > 0 && (
        <button type="button" className="link-btn nc-more" onClick={() => setAll(true)}>
          {t.cut} earlier {t.cut === 1 ? 'line' : 'lines'}
        </button>
      )}
      <pre>{all ? text : t.text}</pre>
    </div>
  );
}

function BashBody({ tool }: { tool: Tool }) {
  const o = (tool.input ?? {}) as Record<string, unknown>;
  const cmd = typeof o.command === 'string' ? o.command : '';
  return (
    <div className="nc-tbody">
      <div className="nc-cmdrow">
        <pre className="nc-cmdline">
          <span className="nc-prompt">$ </span>
          {cmd}
        </pre>
        {cmd && (
          <button type="button" className="nc-out-copy" title="Copy the command" aria-label="Copy the command" onClick={(e) => void copyAndSay(cmd, e.currentTarget)}>
            <Icon name="copy" />
            <span>Copy</span>
          </button>
        )}
      </div>
      <Output text={tool.output ?? ''} error={tool.status === 'error'} />
    </div>
  );
}

function TodoBody({ tool }: { tool: Tool }) {
  const todos = todosOf(tool.input);
  if (!todos.length) return null;
  return (
    <ul className="nc-tbody nc-todos">
      {todos.map((t, i) => (
        <li key={i} className={`is-${t.status}`}>
          <Icon name={t.status === 'completed' ? 'check' : t.status === 'in_progress' ? 'arrowRight' : 'circle'} />
          <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  );
}

/** What an unknown or small tool was given and gave, for its expanded row. */
function DetailsBody({ tool }: { tool: Tool }) {
  const input = inputText(tool.input);
  const smallInput = toolPath(tool.name, tool.input) || ['Grep', 'Glob', 'WebSearch', 'WebFetch'].includes(tool.name);
  return (
    <div className="nc-tbody">
      {!smallInput && input && input !== '{}' && <pre className="nc-input">{input}</pre>}
      {tool.clipped && <p className="nc-quiet">The input was too long and is cut here.</p>}
      {tool.output ? <Output text={tool.output} error={tool.status === 'error'} lines={16} /> : <p className="nc-quiet">{tool.status === 'running' ? 'Running…' : 'No output.'}</p>}
    </div>
  );
}

interface ToolProps {
  item: Item;
  compact: boolean;
  waiting: boolean;
  waitingFor: Set<string>;
}

function ToolHead({ tool, arg, open, onToggle, state, acts }: { tool: Tool; arg: string; open?: boolean; onToggle?: () => void; state: ReactNode; acts?: ReactNode }) {
  const body = (
    <>
      <Icon name={toolIcon(tool.name)} className="nc-ticon" />
      <span className="nc-tname">{toolLabel(tool.name)}</span>
      <span className="nc-targ" title={arg}>
        {arg}
      </span>
      {state}
    </>
  );
  const head = !onToggle ? (
    <div className="nc-thead">{body}</div>
  ) : (
    <button type="button" className="nc-thead" aria-expanded={open} onClick={onToggle}>
      {body}
    </button>
  );
  if (!acts) return head;
  return (
    <div className="nc-thead-row">
      {head}
      <span className="nc-tacts">{acts}</span>
    </div>
  );
}

/** A small button of a tool's head. */
function TAct({ icon, label, onClick, disabled }: { icon: Parameters<typeof Icon>[0]['name']; label: string; onClick: (e: MouseEvent<HTMLButtonElement>) => void; disabled?: boolean }) {
  return (
    <button type="button" className="nc-tact" title={label} aria-label={label} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

const strOf = (v: unknown) => (typeof v === 'string' ? v : '');

/** The line an edit put `text` on, read from the file as it is now (1-based; 0 when not found). */
async function lineOfText(at: Located, text: string): Promise<number> {
  const needle = text.split('\n').find((l) => l.trim()) ?? '';
  if (!needle) return 0;
  try {
    const r = await api.fsRead(at.machineId, at.path, 2 << 20);
    const i = r.content.indexOf(needle);
    return i < 0 ? 0 : r.content.slice(0, i).split('\n').length;
  } catch {
    return 0;
  }
}

/** Preview and Open in Code view for a tool that works on one file. */
function FileActs({ tool, path }: { tool: Tool; path: string }) {
  const rich = useRich();
  const place = useContext(NcPlace);
  if (!rich || !place || !path) return null;
  const o = inputOf(tool.input);
  const open = async () => {
    const at = place.locate(path);
    const edited = strOf(o.new_string) || (Array.isArray(o.edits) ? strOf(inputOf(o.edits[0]).new_string) : '');
    const line = typeof o.offset === 'number' ? o.offset : edited ? await lineOfText(at, edited) : 0;
    rich.openInCode(at, line);
  };
  return (
    <>
      <TAct icon="eye" label={`Preview ${path}`} onClick={() => rich.openFile(path, typeof o.offset === 'number' ? o.offset : 0)} />
      <TAct icon="code" label="Open in Code view" onClick={() => void open()} />
    </>
  );
}

/** The pictures a tool's result gave: kept by the hub (the tool's images), or the picture file it read. */
function ToolPictures({ tool, path }: { tool: Tool; path: string }) {
  const place = useContext(NcPlace);
  if (!place) return null;
  const kept = tool.images ?? [];
  const read = tool.name === 'Read' && tool.status === 'done' && path && isImagePath(path) && !kept.length ? place.locate(path) : null;
  if (!kept.length && !read) return null;
  const base = `/api/sessions/${encodeURIComponent(place.sessionId)}/nextcode/images/`;
  const pics: Pic[] = kept.map((n) => ({ src: base + encodeURIComponent(n), name: n }));
  if (read) pics.push({ src: fsRawUrl(read.machineId, read.path), name: path.slice(path.lastIndexOf('/') + 1) });
  return (
    <div className="nc-tbody nc-tool-pics">
      <Thumbs pics={pics} />
    </div>
  );
}

/** Lines of a written file shown before "Show all". */
const FILE_LINES = 16;

/** A file the agent wrote: its rendered preview or its source, with Copy and Open in Code view. */
function WriteCard({ tool, compact, waiting }: { tool: Tool; compact: boolean; waiting: boolean }) {
  const rich = useRich();
  const place = useContext(NcPlace);
  const o = inputOf(tool.input);
  const path = strOf(o.file_path);
  const content = strOf(o.content);
  const kind = fileKind(path);
  const previewable = kind === 'markdown' || kind === 'svg' || kind === 'html';
  const [view, setView] = useState<'preview' | 'source'>(previewable ? 'preview' : 'source');
  const [open, setOpen] = useState<boolean | null>(null);
  const [all, setAll] = useState(false);
  const shown = open ?? !compact;
  const lines = content ? content.split('\n').length - (content.endsWith('\n') ? 1 : 0) : 0;
  const at = place && path ? place.locate(path) : null;
  const done = tool.status === 'done';
  const name = path.slice(path.lastIndexOf('/') + 1);
  const svgSrc = useMemo(() => (kind === 'svg' && content ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}` : ''), [kind, content]);
  const acts = (
    <>
      {shown && previewable && (
        <span className="segmented xs nc-tview" role="radiogroup" aria-label={`Show ${name}`}>
          <button type="button" role="radio" className="segmented-item" aria-checked={view === 'preview'} onClick={() => setView('preview')}>
            Preview
          </button>
          <button type="button" role="radio" className="segmented-item" aria-checked={view === 'source'} onClick={() => setView('source')}>
            Source
          </button>
        </span>
      )}
      {content && <TAct icon="copy" label={`Copy ${name}`} onClick={(e) => void copyAndSay(content, e.currentTarget)} />}
      {at && done && <TAct icon="code" label="Open in Code view" onClick={() => rich?.openInCode(at)} />}
      {at && done && (
        <a className="nc-tact" href={`${fsRawUrl(at.machineId, at.path)}&download=1`} download={name} title={`Download ${name}`} aria-label={`Download ${name}`} onClick={onDownloadClick}>
          <Icon name="download" />
        </a>
      )}
    </>
  );
  const state = <ToolState tool={tool} waiting={waiting} done={lines ? <span className="nc-add">+{lines}</span> : null} />;
  const cut = !all && view === 'source' && lines > FILE_LINES;
  return (
    <div className={`nc-tool nc-file ${shown ? 'is-open' : ''} is-${tool.status}`}>
      <ToolHead tool={tool} arg={toolArg(tool.name, tool.input, compact)} open={shown} onToggle={() => setOpen(!shown)} state={state} acts={acts} />
      {shown && content && at && (
        <div className={`nc-tbody nc-file-body is-${view === 'preview' ? kind : 'source'} ${all ? 'is-all' : ''}`}>
          {view === 'preview' && kind === 'markdown' && <FileMarkdown text={content} at={at} />}
          {view === 'preview' && kind === 'svg' && <Thumb src={svgSrc} name={name} className="is-svg" />}
          {view === 'preview' && kind === 'html' && <iframe className="nc-file-frame" title={`${name}: the page, without its scripts`} srcDoc={content} sandbox="" referrerPolicy="no-referrer" />}
          {view === 'source' && <CodeLines text={cut ? content.split('\n').slice(0, FILE_LINES).join('\n') : content} path={path} />}
          {(cut || (view === 'preview' && kind === 'markdown' && !all && lines > 24)) && (
            <button type="button" className="link-btn nc-more" onClick={() => setAll(true)}>
              Show all {lines} lines
            </button>
          )}
          {tool.clipped && <p className="nc-quiet">The file is long: this shows its start. Open it in the Code view for all of it.</p>}
        </div>
      )}
      {shown && tool.status === 'error' && <DetailsBody tool={tool} />}
    </div>
  );
}

function SubAgent({ item, compact, waitingFor, waiting }: ToolProps) {
  const tool = item.tool!;
  const allItems = useContext(ChildItems);
  const allStreams = useContext(ChildStreams);
  const requests = useContext(ChatRequests);
  const focus = useContext(SubAgentFocus);
  const childItems = allItems.get(item.id) ?? NO_ITEMS;
  const childStreams = allStreams.get(item.id) ?? NO_STREAMS;
  const running = tool.status === 'running';
  // one sub-agent's own card (a row of NextCode's group, or Claude Code's Task), or NextCode's group
  const card = isSubAgentCard(item);
  const inGroup = card && !!item.parent;
  const info = card ? subAgentInfo(item, childItems, childStreams, requests) : null;
  const members = useMemo(
    () => (!card && tool.name === NEXTCODE_AGENTS_TOOL ? childItems.filter(isSubAgentCard).map((c) => subAgentInfo(c, allItems.get(c.id) ?? NO_ITEMS, allStreams.get(c.id) ?? NO_STREAMS, requests)) : []),
    [card, tool.name, childItems, allItems, allStreams, requests],
  );
  const now = useTick(running);
  const [open, setOpen] = useState<boolean | null>(null);
  // open while it works in a wide view (a row of a group stays a row); a finished one folds unless opened
  const shown = open ?? (running && !compact && !inGroup);
  const ref = useRef<HTMLDivElement>(null);
  // the tray asked for this one, or for one of this group's: it opens and comes into sight
  useEffect(() => {
    if (!focus.n) return;
    if (focus.id === item.id) {
      setOpen(true);
      window.setTimeout(() => ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
    } else if (members.some((m) => m.id === focus.id)) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new focus only
  }, [focus.n]);
  const calls = childItems.filter((c) => c.kind === 'tool').length;
  const o = (tool.input ?? {}) as Record<string, unknown>;
  const kind = typeof o.subagent_type === 'string' && o.subagent_type !== 'general-purpose' ? o.subagent_type : '';
  const arg = toolArg(tool.name, tool.input, compact);
  const state = members.length ? <SubAgentsSummary list={members} now={now} start={Date.parse(item.at) || 0} /> : <ToolState tool={tool} waiting={waiting} done={`${calls} ${calls === 1 ? 'tool' : 'tools'}`} />;
  return (
    <div ref={ref} className={`nc-sub ${shown ? 'is-open' : ''} ${info ? `nc-sa is-${info.state}` : ''} ${inGroup ? 'is-row' : ''}`} data-subagent={card ? item.id : undefined}>
      {info ? (
        <SubAgentHead info={info} open={shown} onToggle={() => setOpen(!shown)} now={now} />
      ) : (
        <ToolHead tool={tool} arg={kind ? `${arg} · ${kind}` : arg} open={shown} onToggle={() => setOpen(!shown)} state={state} />
      )}
      {shown && (
        <div className="nc-sub-body">
          {childItems.map((c) => (
            <ItemView key={c.id} item={c} compact waitingFor={waitingFor} nested />
          ))}
          {childStreams.map((st) => (
            <StreamView key={st.id} stream={st} compact />
          ))}
          {!childItems.length && !childStreams.length && <p className="nc-quiet">{running ? 'Starting…' : 'Nothing was kept of its work.'}</p>}
          {tool.output && !running && (
            <div className="nc-sub-result">
              <span className="nc-label">Result</span>
              <Markdown text={tool.output} className="is-small" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The agent's questions as asked: each question with its options in a line. The owner's answer
 * is the reply under it (an answer item); while it waits, only its head shows, the card at the
 * end of the chat holding the questions.
 */
function Asked({ input, tool, waiting }: { input: unknown; tool?: Tool; waiting: boolean }) {
  const qs = useMemo(() => questionsOf(input), [input]);
  const n = qs.length;
  const state = !tool ? null : tool.status === 'denied' ? <span className="nc-tstate is-stopped">skipped</span> : <ToolState tool={tool} waiting={waiting} />;
  const open = !waiting && n > 0;
  return (
    <div className={`nc-tool nc-qrow ${open ? 'is-open' : ''} is-${tool?.status ?? 'done'}`}>
      <div className="nc-thead">
        <Icon name="help" className="nc-ticon" />
        <span className="nc-tname">Asked</span>
        <span className="nc-targ">{n ? `${n} ${n === 1 ? 'question' : 'questions'}` : ''}</span>
        {state}
      </div>
      {open && (
        <div className="nc-tbody">
          {qs.map((q, i) => (
            <div key={q.question} className="nc-qrow-q">
              <span>
                {n > 1 ? `${i + 1}. ` : ''}
                {q.question}
                {q.multiSelect && <span className="nc-quiet"> · choose any</span>}
              </span>
              {q.options.length > 0 && <span className="nc-qrow-opts">{q.options.map((o) => o.label).join(' · ')}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The owner's answer to the agent's questions, as their own reply; the questions above it when no tool call shows them (Codex). */
function AnswerItem({ item }: { item: Item }) {
  const a = item.answer;
  const shown = useContext(AskedShown);
  const lines = useMemo(() => answerLines(a?.input, a?.answers), [a?.input, a?.answers]);
  const asked = useMemo(() => questionsOf(a?.input).length > 0, [a?.input]);
  if (!a) return null;
  const when = answerTime(item.at);
  return (
    <>
      {asked && !(a.toolUseId && shown.has(a.toolUseId)) && <Asked input={a.input} waiting={false} />}
      <div className="nc-me nc-me-ans" role="group" aria-label={a.skipped ? 'You skipped the question' : 'Your answer'} title={formatDateTime(item.at)}>
        <span className="nc-me-kicker">
          <Icon name={a.skipped ? 'skip' : 'reply'} />
          {a.skipped ? 'Skipped' : 'Your answer'}
          {when && ` · ${when}`}
        </span>
        {a.skipped ? (
          <span className="nc-me-line nc-quiet">Nothing chosen: the agent went on without it.</span>
        ) : (
          <>
            {lines.map((l) => (
              <span key={l.label} className={`nc-me-line ${l.header ? '' : 'is-q'}`}>
                {l.header ? <b>{l.label}</b> : <span className="nc-me-q">{l.label}</span>}
                {l.values.map((v, i) => (
                  <span key={i}>
                    {i > 0 && ', '}
                    {v.own ? <i className="nc-me-own">“{v.text}”</i> : v.text}
                  </span>
                ))}
              </span>
            ))}
            {a.message && <span className="nc-me-line">{a.message}</span>}
            {!lines.length && !a.message && item.text && <span className="nc-me-line">{item.text}</span>}
          </>
        )}
      </div>
    </>
  );
}

/**
 * The agent's plan as it gave it, folded to its first lines; the owner's decision is the reply
 * under it (an answer item). While it waits, only its head shows: the card at the end of the
 * chat holds the plan.
 */
function PlanRow({ tool, waiting }: { tool: Tool; waiting: boolean }) {
  const plan = planOf(tool.input);
  const title = planTitle(plan);
  const [all, setAll] = useState(false);
  const [over, setOver] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const open = !waiting && tool.status !== 'running' && plan !== '';
  // "Show all" only when the plan is longer than the fold; the Markdown renders late and the width changes
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || all) return;
    const check = () => setOver(el.scrollHeight > el.clientHeight + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [open, all, plan]);
  const state = tool.status === 'done' || tool.status === 'denied' ? null : <ToolState tool={tool} waiting={waiting} />;
  return (
    <div className={`nc-tool nc-planrow ${open ? 'is-open' : ''} is-${tool.status}`}>
      <div className="nc-thead">
        <Icon name="checklist" className="nc-ticon" />
        <span className="nc-tname">Plan</span>
        <span className="nc-targ" title={title}>
          {title}
        </span>
        {state}
      </div>
      {open && (
        <div className="nc-tbody">
          <div ref={box} className={`nc-planrow-md ${all ? 'is-all' : over ? 'is-over' : ''}`}>
            <Markdown text={plan} />
          </div>
          {over && !all && (
            <button type="button" className="link-btn nc-more" onClick={() => setAll(true)}>
              Show all
            </button>
          )}
          {tool.status === 'error' && tool.output && <Output text={tool.output} error />}
        </div>
      )}
    </div>
  );
}

/** The owner's decision on the agent's plan, as their reply under it: approved (into a mode), or keep planning with their note. */
function PlanDecision({ item }: { item: Item }) {
  const a = item.answer!;
  const when = answerTime(item.at);
  return (
    <div className="nc-me nc-me-ans" role="group" aria-label="Your decision" title={formatDateTime(item.at)}>
      <span className="nc-me-kicker">
        <Icon name="reply" />
        Your decision
        {when && ` · ${when}`}
      </span>
      {a.approved ? (
        <>
          <span className="nc-me-line nc-me-verdict is-ok">
            <Icon name="check" />
            Approved
          </span>
          {a.mode && <span className="nc-me-sub">{approvedIn(a.mode)}</span>}
        </>
      ) : (
        <>
          <span className="nc-me-line nc-me-verdict is-again">
            <Icon name="again" />
            Keep planning
          </span>
          {a.message ? <span className="nc-me-line nc-me-own">“{a.message}”</span> : <span className="nc-me-sub">No note: it plans again on its own</span>}
        </>
      )}
    </div>
  );
}

function ToolView(props: ToolProps) {
  const { item, compact, waiting } = props;
  const tool = item.tool!;
  const look = toolLook(tool.name);
  const diff = useMemo(() => (look === 'diff' ? toolDiff(tool.name, tool.input) : null), [look, tool.name, tool.input]);
  // the wide view shows a diff and a failed call's output at once; a command, like the rest, on a click
  const [open, setOpen] = useState<boolean | null>(null);
  if (look === 'agent') return <SubAgent {...props} />;
  if (tool.name === 'Write') return <WriteCard tool={tool} compact={compact} waiting={waiting} />;
  const arg = toolArg(tool.name, tool.input, compact);
  const path = toolPath(tool.name, tool.input);
  const wide = !compact && (look === 'diff' || look === 'todo');
  const shown = open ?? (wide || (!compact && tool.status === 'error'));
  const done = diff ? <DiffStat diff={diff} /> : look === 'bash' ? 'done' : toolMeta(tool);
  const state = <ToolState tool={tool} waiting={waiting} done={done} />;
  const body = shown ? look === 'diff' && diff ? <DiffBody diff={diff} /> : look === 'bash' ? <BashBody tool={tool} /> : look === 'todo' ? <TodoBody tool={tool} /> : <DetailsBody tool={tool} /> : null;
  return (
    <div className={`nc-tool ${shown ? 'is-open' : ''} is-${tool.status}`}>
      <ToolHead tool={tool} arg={arg} open={shown} onToggle={() => setOpen(!shown)} state={state} acts={path && tool.name !== 'LS' ? <FileActs tool={tool} path={path} /> : undefined} />
      {body}
      <ToolPictures tool={tool} path={path} />
    </div>
  );
}

interface ItemProps {
  item: Item;
  compact: boolean;
  /** The tool calls a request waits on. */
  waitingFor: Set<string>;
  /** Inside a sub-agent's group. */
  nested?: boolean;
}

function ItemViewImpl({ item, compact, waitingFor, nested = false }: ItemProps) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} />;
    case 'text':
      return <Reply item={item} nested={nested} />;
    case 'thinking':
      return <Thinking text={item.text ?? ''} />;
    case 'tool':
      if (!item.tool) return null;
      if (item.tool.name === ASK_TOOL) return <Asked input={item.tool.input} tool={item.tool} waiting={waitingFor.has(item.id)} />;
      if (item.tool.name === PLAN_TOOL) return <PlanRow tool={item.tool} waiting={waitingFor.has(item.id)} />;
      return <ToolView item={item} compact={compact} waiting={waitingFor.has(item.id)} waitingFor={waitingFor} />;
    case 'prompt':
      return <TaskPrompt text={item.text ?? ''} />;
    case 'error':
      return <ErrorItem text={item.text ?? ''} />;
    case 'notice':
      return <span className="nc-notice">{item.text}</span>;
    case 'answer':
      return item.answer?.kind === 'plan' ? <PlanDecision item={item} /> : <AnswerItem item={item} />;
    default:
      return null;
  }
}

export const ItemView = memo(ItemViewImpl);

function Reply({ item, nested }: { item: Item; nested: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useMessageMenu(ref, 'Message from NextCode', '', item.text ?? '');
  return (
    <div className="nc-reply" ref={ref}>
      <ReplyText item={item} className={nested ? 'is-small' : ''} />
      {!!item.text?.trim() && (
        <button type="button" className="nc-reply-copy" title="Copy this reply as Markdown" aria-label="Copy this reply" onClick={(e) => void copyAndSay(item.text ?? '', e.currentTarget)}>
          <Icon name="copy" />
          <span>Copy</span>
        </button>
      )}
    </div>
  );
}

/** The task a sub-agent was given. */
function TaskPrompt({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="nc-prompt-item">
      <button type="button" className="nc-thought" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="message" />
        <span>Task given</span>
        <Icon name={open ? 'chevronUp' : 'chevronDown'} className="nc-chev" />
      </button>
      {open && <div className="nc-thought-text">{text}</div>}
    </div>
  );
}

/** The arguments a streamed tool call has so far (its JSON is not whole yet). */
function partialArg(json: string): string {
  const m = /"(command|file_path|notebook_path|pattern|url|query|description)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(json);
  if (!m) return '';
  try {
    return (JSON.parse(`"${m[2].replace(/\\$/, '')}"`) as string).split('\n')[0];
  } catch {
    return m[2];
  }
}

/** A block being streamed: text with the caret, thinking, or a tool call being written. */
export const StreamView = memo(function StreamView({ stream, compact }: { stream: Stream; compact: boolean }) {
  const live = !stream.ended;
  if (stream.kind === 'thinking') return <Thinking text={stream.text} live={live} />;
  if (stream.kind === 'tool') {
    const tool: Tool = { name: stream.name || 'Tool', status: live ? 'running' : 'stopped' };
    return (
      <div className="nc-tool">
        <ToolHead tool={tool} arg={partialArg(stream.text)} state={<ToolState tool={tool} waiting={false} />} />
      </div>
    );
  }
  return <StreamText stream={stream} live={live} className={compact && stream.parent ? 'is-small' : ''} />;
});

/** A reply being streamed, shown smoothly (smooth.ts), with the caret while more comes. */
function StreamText({ stream, live, className }: { stream: Stream; live: boolean; className: string }) {
  const shown = useSmoothText(stream.text, live, stream.id, true);
  const caret = live || shown.length < stream.text.length;
  if (!shown && caret) {
    return (
      <div className="nc-md">
        <span className="nc-caret" aria-hidden="true" />
      </div>
    );
  }
  return <GrowingMarkdown text={shown} caret={caret} className={className} />;
}
