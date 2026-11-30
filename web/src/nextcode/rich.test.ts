// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { asPaste, enhanceHtml, fileKind, isLocalUrl, isShellLang, pathRef, resolvePath } from './rich';

describe('pathRef', () => {
  it('takes file paths, with a line', () => {
    expect(pathRef('src/app.ts')).toEqual({ path: 'src/app.ts', line: 0 });
    expect(pathRef('web/vite.config.ts:12')).toEqual({ path: 'web/vite.config.ts', line: 12 });
    expect(pathRef('./a/b.md:3:9')).toEqual({ path: './a/b.md', line: 3 });
    expect(pathRef('/home/me/x/.env.production')).toEqual({ path: '/home/me/x/.env.production', line: 0 });
    expect(pathRef('package.json')).toEqual({ path: 'package.json', line: 0 });
    expect(pathRef('Dockerfile')).toEqual({ path: 'Dockerfile', line: 0 });
    expect(pathRef('~/notes/todo.md')).toEqual({ path: '~/notes/todo.md', line: 0 });
  });
  it('leaves what is not a file', () => {
    for (const t of ['npm install', 'express-rate-limit@7', '/event/{slug}', '/home/erdin/public_html/minigames/web', 'mgapi.dnb3e9vcn349v39d.xyz', 'https://x.dev/a.md', 'VITE_API_URL=https://a', 'v1.2.3', 'e.g.', 'src/', '--flag.md', 'a b.md'])
      expect(pathRef(t), t).toBeNull();
  });
});

describe('resolvePath', () => {
  it('makes a path absolute from the folder', () => {
    expect(resolvePath('/w/app', 'src/a.ts')).toBe('/w/app/src/a.ts');
    expect(resolvePath('/w/app/', './b/../c.md')).toBe('/w/app/c.md');
    expect(resolvePath('/w/app', '/etc/hosts')).toBe('/etc/hosts');
    expect(resolvePath('/w/app', '~/x.md', '/home/me')).toBe('/home/me/x.md');
  });
});

describe('isLocalUrl', () => {
  it('is a dev server on this computer', () => {
    expect(isLocalUrl('http://localhost:5173/')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:8080/x')).toBe(true);
    expect(isLocalUrl('http://app.localhost:3000')).toBe(true);
    expect(isLocalUrl('https://example.com')).toBe(false);
    expect(isLocalUrl('localhost:5173')).toBe(false);
  });
});

describe('fileKind and shells', () => {
  it('names how a file is shown', () => {
    expect(fileKind('a/README.md')).toBe('markdown');
    expect(fileKind('logo.svg')).toBe('svg');
    expect(fileKind('shot.PNG')).toBe('image');
    expect(fileKind('index.html')).toBe('html');
    expect(fileKind('main.go')).toBe('text');
    expect(isShellLang('Bash')).toBe(true);
    expect(isShellLang('ts')).toBe(false);
  });
  it('types a command as one paste, never run', () => {
    expect(asPaste('cd a\nbun run build\n')).toBe('\x1b[200~cd a\nbun run build\x1b[201~');
    // a paste end inside the text cannot end the paste early
    expect(asPaste('a\x1b[201~\nrm -rf x')).toBe('\x1b[200~a\nrm -rf x\x1b[201~');
  });
});

describe('enhanceHtml', () => {
  it('gives a fenced block its head, highlighted', () => {
    const out = enhanceHtml('<pre><code class="language-bash">cd a\nbun run build\n</code></pre>', { highlight: (c) => `<span class="hljs-built_in">${c}</span>` });
    const el = Object.assign(document.createElement('div'), { innerHTML: out });
    expect(el.querySelector('.nc-code-lang')?.textContent).toBe('bash');
    expect(el.querySelector('[data-nc-act="copy"]')).not.toBeNull();
    expect(el.querySelector('[data-nc-act="run"]')).not.toBeNull();
    expect(el.querySelector('pre code .hljs-built_in')).not.toBeNull();
    expect(el.querySelector('pre code')?.textContent).toBe('cd a\nbun run build\n');
  });
  it('gives a block in another language Copy only, and a diagram its two views', () => {
    const el = Object.assign(document.createElement('div'), { innerHTML: enhanceHtml('<pre><code class="language-ts">x</code></pre><pre><code class="language-mermaid">graph TD; A--&gt;B</code></pre>') });
    const [ts, mm] = Array.from(el.querySelectorAll('.nc-code'));
    expect(ts.querySelector('[data-nc-act="run"]')).toBeNull();
    expect(mm.classList.contains('is-mermaid')).toBe(true);
    expect(mm.querySelector('.nc-mermaid')).not.toBeNull();
    expect((mm.querySelector('pre') as HTMLElement).hidden).toBe(true);
  });
  it('marks paths, local links and dev servers, and leaves the rest', () => {
    const html = '<p><code>web/vite.config.ts:12</code> <code>npm test</code> <a href="docs/DEPLOY.md">deploy</a> <a href="https://x.dev" target="_blank">x</a> <a href="http://localhost:5173/" target="_blank">app</a></p>';
    const el = Object.assign(document.createElement('div'), { innerHTML: enhanceHtml(html) });
    const path = el.querySelector('code.nc-path') as HTMLElement;
    expect(path.dataset.ncPath).toBe('web/vite.config.ts');
    expect(path.dataset.ncLine).toBe('12');
    expect(el.querySelectorAll('code.nc-path')).toHaveLength(1);
    const link = el.querySelector('a.nc-path-link') as HTMLAnchorElement;
    expect(link.dataset.ncPath).toBe('docs/DEPLOY.md');
    expect(link.getAttribute('target')).toBeNull();
    expect(el.querySelector('a[href="https://x.dev"]')?.getAttribute('target')).toBe('_blank');
    expect((el.querySelector('[data-nc-act="preview-url"]') as HTMLElement).dataset.url).toBe('http://localhost:5173/');
  });
  it('escapes what goes into attributes', () => {
    const el = Object.assign(document.createElement('div'), { innerHTML: enhanceHtml('<pre><code class="language-a&quot;b">x</code></pre>') });
    expect(el.querySelector('.nc-code')?.getAttribute('data-lang')).toBe('a"b');
    expect(el.querySelectorAll('script, [onerror]')).toHaveLength(0);
  });
  it('opens a picture large, and says which one is missing', () => {
    const el = Object.assign(document.createElement('div'), { innerHTML: enhanceHtml('<p><img src="/api/x.png" alt="shot"><img alt="remote"></p>') });
    expect(el.querySelector('img.nc-img')?.getAttribute('data-nc-act')).toBe('image');
    expect(el.querySelector('.nc-img-missing')?.textContent).toBe('remote');
  });
});
