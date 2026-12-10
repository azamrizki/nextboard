// Conventional Commits 1.0.0 in the commit boxes (Settings › Skills, conventional-commits on for
// the commit button): the header parsed into its type, scope and "!", what release it makes, and
// warnings with a one-click fix where the fix is plain. A warning never blocks a commit.

export type Bump = 'major' | 'minor' | 'patch' | null;

export interface CommitType {
  type: string;
  hint: string;
  bump: Bump;
}

export const COMMIT_TYPES: CommitType[] = [
  { type: 'feat', hint: 'A new capability', bump: 'minor' },
  { type: 'fix', hint: 'A bug fix', bump: 'patch' },
  { type: 'docs', hint: 'Documentation only', bump: null },
  { type: 'refactor', hint: 'Same behaviour, better code', bump: null },
  { type: 'perf', hint: 'Faster or lighter', bump: null },
  { type: 'test', hint: 'Tests only', bump: null },
  { type: 'build', hint: 'Build system, dependencies', bump: null },
  { type: 'ci', hint: 'CI configuration', bump: null },
  { type: 'style', hint: 'Formatting only', bump: null },
  { type: 'chore', hint: 'Anything else', bump: null },
  { type: 'revert', hint: 'Undo a commit (Refs: <sha>)', bump: null },
];

const KNOWN = new Set(COMMIT_TYPES.map((t) => t.type));
const ALIASES: Record<string, string> = { feature: 'feat', features: 'feat', bugfix: 'fix', hotfix: 'fix', doc: 'docs', tests: 'test', refactoring: 'refactor', performance: 'perf' };
// first words in the past tense, and what the imperative is
const PAST: Record<string, string> = {
  added: 'add',
  fixed: 'fix',
  updated: 'update',
  removed: 'remove',
  changed: 'change',
  implemented: 'implement',
  improved: 'improve',
  renamed: 'rename',
  moved: 'move',
  created: 'create',
  deleted: 'delete',
  refactored: 'refactor',
  replaced: 'replace',
  allowed: 'allow',
  made: 'make',
  dropped: 'drop',
  bumped: 'bump',
  upgraded: 'upgrade',
  documented: 'document',
  cleaned: 'clean',
};

export const MAX_HEADER = 72;

export interface Header {
  type: string;
  scope: string;
  breaking: boolean;
  description: string;
}

const HEADER = /^([A-Za-z]+)(?:\(([^()\r\n]*)\))?(!)?:[ \t]*(.*)$/;

/** The header's parts, null when the line is not of the form type(scope)!: description. */
export function parseHeader(line: string): Header | null {
  const m = HEADER.exec(line.trim());
  if (!m) return null;
  return { type: m[1], scope: m[2] ?? '', breaking: !!m[3], description: m[4].trim() };
}

export function formatHeader(h: Header): string {
  return `${h.type}${h.scope ? `(${h.scope})` : ''}${h.breaking ? '!' : ''}: ${h.description}`;
}

const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:\s*\S/m;

/** What release a message makes (semantic-release): ! or BREAKING CHANGE major, feat minor, fix patch. */
export function releaseOf(message: string): Bump {
  const h = parseHeader(message.split('\n')[0] ?? '');
  if (!h || !KNOWN.has(h.type)) return null;
  if (h.breaking || BREAKING_FOOTER.test(message.split('\n').slice(1).join('\n'))) return 'major';
  return COMMIT_TYPES.find((t) => t.type === h.type)?.bump ?? null;
}

/**
 * The message with its header changed: type, scope or "!" from the chips above the box. A first
 * line that is no header yet becomes the description.
 */
export function withHeader(message: string, patch: Partial<Omit<Header, 'description'>>): string {
  const [first = '', ...rest] = message.split('\n');
  const cur = parseHeader(first) ?? { type: '', scope: '', breaking: false, description: first.trim() };
  const next = { ...cur, ...patch };
  if (!next.type) next.type = 'chore';
  return [formatHeader(next), ...rest].join('\n');
}

export interface Lint {
  /** Nothing to say: a header in the form, with nothing to improve. */
  ok: boolean;
  warnings: string[];
  /** The whole message with the plain fixes made, when there are any. */
  fix?: string;
  bump: Bump;
}

const imperative = (d: string) => {
  const [w, ...rest] = d.split(' ');
  const to = PAST[w.toLowerCase()];
  return to ? [to, ...rest].join(' ') : d;
};
const lowerFirst = (d: string) => (/^[A-Z][a-z]/.test(d) ? d[0].toLowerCase() + d.slice(1) : d);
const noPeriod = (d: string) => d.replace(/[.\s]+$/, '');

/** The type a plain subject most likely has, from its first word. */
function guessType(subject: string): string {
  const w = subject.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (/^(add|added|implement|implemented|create|created|introduce|support|allow)$/.test(w)) return 'feat';
  if (/^(fix|fixed|fixes|correct|corrected|repair)$/.test(w)) return 'fix';
  if (/^(doc|docs|document|documented|readme)$/.test(w)) return 'docs';
  if (/^(refactor|refactored|restructure|simplify)$/.test(w)) return 'refactor';
  if (/^(test|tests)$/.test(w)) return 'test';
  return 'chore';
}

/** Checks a message against Conventional Commits 1.0.0. */
export function lintMessage(message: string, scope = ''): Lint {
  const lines = message.replace(/\r\n/g, '\n').split('\n');
  const first = lines[0] ?? '';
  if (!first.trim()) return { ok: false, warnings: [], bump: null };
  const warnings: string[] = [];
  const h = parseHeader(first);
  const restOf = (header: string) => [header, ...lines.slice(1)].join('\n');
  if (!h) {
    const desc = noPeriod(lowerFirst(imperative(first.trim())));
    warnings.push('The subject is not Conventional Commits: it needs type(scope): description, in the imperative, without a period.');
    if (/ (and|\+|&) /.test(first)) warnings.push('It also does two things: think of two commits.');
    return { ok: false, warnings, fix: desc ? restOf(formatHeader({ type: guessType(first), scope, breaking: false, description: desc })) : undefined, bump: null };
  }
  const fixed = { ...h };
  let fixable = false;
  const type = h.type.toLowerCase();
  if (!KNOWN.has(type)) {
    const alias = ALIASES[type];
    warnings.push(`“${h.type}” is not a Conventional Commits type: ${COMMIT_TYPES.map((t) => t.type).join(', ')}.`);
    if (alias) {
      fixed.type = alias;
      fixable = true;
    }
  } else if (type !== h.type) {
    warnings.push('The type is lower case.');
    fixed.type = type;
    fixable = true;
  }
  if (/\(\s*\)/.test(first.split(':')[0])) {
    warnings.push('The scope is empty: leave the brackets out.');
    fixable = true;
  } else if (h.scope && !/^[a-z0-9][a-z0-9._/-]*$/.test(h.scope)) {
    warnings.push('The scope is one short lower-case noun, such as db or api.');
    const s = h.scope.trim().toLowerCase().replace(/\s+/g, '-');
    if (/^[a-z0-9][a-z0-9._/-]*$/.test(s)) {
      fixed.scope = s;
      fixable = true;
    }
  }
  if (!h.description) {
    warnings.push('Write a description after the colon.');
  } else {
    if (!/^[A-Za-z]+(\([^()]*\))?!?: \S/.test(first.trim())) {
      warnings.push('One space after the colon.');
      fixable = true;
    }
    const imp = imperative(h.description);
    if (imp !== h.description) {
      warnings.push(`Write it in the imperative: “${imp.split(' ')[0]}”, not “${h.description.split(' ')[0]}”.`);
      fixed.description = imp;
      fixable = true;
    }
    if (lowerFirst(fixed.description) !== fixed.description) {
      warnings.push('The description starts in lower case.');
      fixed.description = lowerFirst(fixed.description);
      fixable = true;
    }
    if (/\.\s*$/.test(h.description)) {
      warnings.push('No period at the end of the subject.');
      fixed.description = noPeriod(fixed.description);
      fixable = true;
    }
  }
  if (first.length > MAX_HEADER) warnings.push(`The subject is ${first.length} characters: keep it to ${MAX_HEADER}.`);
  let rest = lines.slice(1);
  if (rest.length && rest[0].trim() !== '') {
    warnings.push('Leave a blank line after the subject.');
    rest = ['', ...rest];
    fixable = true;
  }
  const lowerFooter = rest.findIndex((l) => /^breaking[ -]change:/i.test(l) && !/^BREAKING[ -]CHANGE:/.test(l));
  if (lowerFooter >= 0) {
    warnings.push('BREAKING CHANGE is upper case.');
    rest = rest.map((l, i) => (i === lowerFooter ? l.replace(/^breaking([ -])change:/i, 'BREAKING$1CHANGE:') : l));
    fixable = true;
  }
  const fix = fixable && fixed.description ? [formatHeader(fixed), ...rest].join('\n') : undefined;
  const bump = releaseOf(fix ?? message);
  return { ok: warnings.length === 0, warnings, fix: fix !== message ? fix : undefined, bump };
}
