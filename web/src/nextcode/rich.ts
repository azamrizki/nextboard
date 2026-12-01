// What the chat makes of the agent's Markdown and files, beyond the text (DESIGN.md §3.20):
// fenced blocks get a head with their language, Copy and, for a shell, Run in terminal; a path in
// code or a link to a local file opens its preview; a link to a dev server on This PC gets
// Preview; a ```mermaid block becomes its diagram. The buttons are plain markup (the reply is
// rendered HTML), handled by one click handler on the chat (Rich.tsx) through data-nc-act.

import { iconMarkup } from '../components/Icon';

/** Fenced block languages that are commands for a shell: they get Run in terminal. */
const SHELL = new Set(['bash', 'sh', 'zsh', 'shell', 'console', 'shellsession', 'sh-session', 'fish']);
export const isShellLang = (lang: string) => SHELL.has(lang.trim().toLowerCase());

/** Extensions a path in a reply is taken as a file by (a name like "api.example.xyz" is not one). */
const FILE_EXT = new Set(
  (
    'md markdown mdx txt log csv tsv json jsonc json5 yml yaml toml ini cfg conf env lock xml html htm css scss sass less ' +
    'js mjs cjs jsx ts tsx mts cts vue svelte astro php py pyi rb go mod sum rs java kt kts swift c h cc cpp hpp cs ' +
    'sh bash zsh fish sql graphql gql proto prisma tf hcl dockerfile gradle properties plist ' +
    'png jpg jpeg gif webp svg ico bmp avif pdf'
  ).split(' '),
);
/** Names that are files without an extension of that list. */
const FILE_NAMES = new Set(['Dockerfile', 'Makefile', 'Procfile', 'Gemfile', 'Rakefile', 'Caddyfile', 'Jenkinsfile', 'LICENSE', 'README', '.env', '.gitignore', '.dockerignore', '.htaccess', '.npmrc', '.nvmrc', '.editorconfig', '.prettierrc', '.eslintrc']);

export interface PathRef {
  path: string;
  /** 1-based, 0 when none was given. */
  line: number;
}

/**
 * A file path as an agent writes one in code or a link: "src/app.ts", "./a/b.md:12",
 * "/home/me/x/.env.production", "web/vite.config.ts:12:5". Not a URL, a command, a route with
 * placeholders ("/event/{slug}"), a folder, or a host name.
 */
export function pathRef(text: string): PathRef | null {
  const t = text.trim();
  if (!t || t.length > 400 || /\s|[{}<>*?|"'`=,;()[\]]|:\/\//.test(t)) return null;
  const m = /^(.*?)(?::(\d{1,6})(?::\d{1,4})?)?$/.exec(t);
  if (!m) return null;
  const path = m[1];
  const line = m[2] ? Number(m[2]) : 0;
  if (!path || path.endsWith('/') || path.startsWith('-')) return null;
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (!base || !/^[\w.@+-]+$/.test(base)) return null;
  if (!/^(~\/|\.{1,2}\/|\/)?[\w.@+-]+(\/[\w.@+-]+)*$/.test(path)) return null;
  const known = FILE_NAMES.has(base) || /^\.env(\.[\w-]+)?$/.test(base);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (!known && !FILE_EXT.has(ext)) return null;
  // "e.g." and version-like names are not files
  if (!known && !/[A-Za-z_]/.test(base.slice(0, dot))) return null;
  return { path, line };
}

/** An absolute path for one the agent wrote relative to its folder (or with ~ for the home folder). */
export function resolvePath(cwd: string, p: string, home = ''): string {
  let abs = p;
  if (p.startsWith('~/')) abs = home ? `${home.replace(/\/+$/, '')}/${p.slice(2)}` : p;
  else if (!p.startsWith('/')) abs = `${cwd.replace(/\/+$/, '')}/${p}`;
  const out: string[] = [];
  for (const seg of abs.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return abs.startsWith('/') ? `/${out.join('/')}` : out.join('/');
}

/** A dev server on This PC or its loopback: what Preview opens in a web tile. */
export function isLocalUrl(u: string): boolean {
  try {
    const url = new URL(u);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  } catch {
    return false;
  }
}

/** How a file is shown: rendered, as a picture, in a sandboxed frame, or as its text. */
export type FileKind = 'markdown' | 'image' | 'svg' | 'html' | 'pdf' | 'text';

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'avif']);

export function fileKind(path: string): FileKind {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : '';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return 'markdown';
  if (ext === 'svg') return 'svg';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'pdf') return 'pdf';
  return 'text';
}

export const isImagePath = (path: string) => {
  const k = fileKind(path);
  return k === 'image' || k === 'svg';
};

/**
 * Text typed into a shell as one paste: with bracketed paste a shell (bash 5.1+, zsh, fish) keeps
 * every line in its input instead of running each at its newline, so nothing runs until Enter.
 */
export function asPaste(text: string): string {
  const body = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').replace(/\x1b\[20[01]~/g, '');
  return `\x1b[200~${body}\x1b[201~`;
}

export interface EnhanceOptions {
  /** Highlighted HTML (escaped) of a block by its language name, or null. */
  highlight?: (code: string, lang: string) => string | null;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function button(act: string, label: string, icon: Parameters<typeof iconMarkup>[0], extra = '', text = true): string {
  return `<button type="button" class="nc-code-btn" data-nc-act="${act}" aria-label="${esc(label)}" title="${esc(label)}"${extra}>${iconMarkup(icon)}${text ? `<span>${esc(label)}</span>` : ''}</button>`;
}

/**
 * The reply's sanitised HTML with the chat's own parts added (see the top of this file). Every
 * value that goes into an attribute is escaped; text stays text.
 */
export function enhanceHtml(html: string, opts: EnhanceOptions = {}): string {
  if (typeof document === 'undefined' || !/<(pre|code|a|img)\b/.test(html)) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const root = tpl.content;

  // fenced blocks
  for (const pre of Array.from(root.querySelectorAll('pre'))) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const lang = (/(?:^|\s)language-([^\s]+)/.exec(code.className)?.[1] ?? '').toLowerCase();
    const src = code.textContent ?? '';
    const box = document.createElement('div');
    box.className = 'nc-code';
    if (lang) box.dataset.lang = lang;
    const acts: string[] = [];
    if (lang === 'mermaid') {
      box.classList.add('is-mermaid');
      acts.push(`<span class="nc-code-tabs" role="group" aria-label="Show"><button type="button" class="nc-code-tab is-on" data-nc-act="mermaid-diagram" aria-pressed="true">Diagram</button><button type="button" class="nc-code-tab" data-nc-act="mermaid-source" aria-pressed="false">Source</button></span>`);
    }
    if (isShellLang(lang)) acts.push(button('run', 'Run in terminal', 'terminal'));
    acts.push(button('copy', 'Copy', 'copy'));
    const head = `<div class="nc-code-head"><span class="nc-code-lang">${esc(lang)}</span><span class="nc-code-acts">${acts.join('')}</span></div>`;
    if (lang !== 'mermaid' && opts.highlight && lang) {
      const hl = opts.highlight(src, lang);
      if (hl !== null) {
        code.innerHTML = hl;
        code.classList.add('hljs');
      }
    }
    box.innerHTML = head;
    pre.replaceWith(box);
    if (lang === 'mermaid') {
      const dia = document.createElement('div');
      dia.className = 'nc-mermaid';
      dia.setAttribute('role', 'img');
      dia.setAttribute('aria-label', 'Diagram');
      box.appendChild(dia);
      pre.hidden = true;
    }
    box.appendChild(pre);
  }

  // a path in inline code: its preview
  for (const code of Array.from(root.querySelectorAll('code'))) {
    if (code.closest('pre')) continue;
    const text = code.textContent ?? '';
    if (isLocalUrl(text.trim())) {
      code.insertAdjacentHTML('afterend', previewButton(text.trim()));
      continue;
    }
    const ref = pathRef(text);
    if (!ref) continue;
    code.classList.add('nc-path');
    code.dataset.ncPath = ref.path;
    if (ref.line) code.dataset.ncLine = String(ref.line);
    code.setAttribute('role', 'button');
    code.setAttribute('tabindex', '0');
    code.title = `Preview ${ref.path}${ref.line ? `, line ${ref.line}` : ''}`;
  }

  // links: a local file opens its preview, a dev server gets Preview
  for (const a of Array.from(root.querySelectorAll('a'))) {
    const href = a.getAttribute('href') ?? '';
    if (!href) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      if (isLocalUrl(href)) a.insertAdjacentHTML('afterend', previewButton(href));
      continue;
    }
    let decoded = href;
    try {
      decoded = decodeURI(href);
    } catch {
      /* keep it as written */
    }
    const ref = pathRef(decoded);
    if (!ref) continue;
    a.removeAttribute('target');
    a.removeAttribute('rel');
    a.setAttribute('href', '#');
    a.classList.add('nc-path-link');
    a.dataset.ncPath = ref.path;
    if (ref.line) a.dataset.ncLine = String(ref.line);
  }

  // pictures open large
  for (const img of Array.from(root.querySelectorAll('img'))) {
    if (!img.getAttribute('src')) {
      img.replaceWith(Object.assign(document.createElement('span'), { className: 'nc-img-missing', textContent: img.getAttribute('alt') || 'Picture' }));
      continue;
    }
    img.classList.add('nc-img');
    img.setAttribute('data-nc-act', 'image');
    // one of the chat's pictures, for the lightbox's row
    img.setAttribute('data-nc-pic', '');
    img.setAttribute('data-src', img.getAttribute('src') ?? '');
    img.setAttribute('data-name', img.getAttribute('alt') || 'Picture');
    img.setAttribute('tabindex', '0');
    img.setAttribute('role', 'button');
    if (!img.getAttribute('alt')) img.setAttribute('alt', 'Picture');
  }

  return tpl.innerHTML;
}

function previewButton(url: string): string {
  return ` <button type="button" class="nc-url-preview" data-nc-act="preview-url" data-url="${esc(url)}" title="${esc(`Open ${url} in a web tile`)}">${iconMarkup('monitor')}<span>Preview</span></button>`;
}
