// The Conventional Commits helpers of a commit box (Git panel, the Code studio's source control),
// shown while the conventional-commits skill is on for the commit button (Settings › Skills): a
// type chip with what each type releases, a scope, a "!" for a breaking change, and a warning
// line under the message with a one-click fix. They edit the message's first line; a warning
// never blocks Commit.

import { useEffectiveSettings } from '../agents/settings';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { Menu, type MenuItem } from '../components/Menu';
import { COMMIT_SKILL, skillOn, type SkillsSettings } from '../settings/skillsHub';
import { COMMIT_TYPES, lintMessage, parseHeader, withHeader, type Bump } from './conventional';
import '../styles/conventional.css';

/** Whether the commit boxes follow Conventional Commits now. */
export function useConventionalCommits(): boolean {
  const s = useEffectiveSettings() as { skills?: SkillsSettings };
  return skillOn(s.skills, 'commit', COMMIT_SKILL);
}

const BUMP_LABEL: Record<Exclude<Bump, null>, string> = { major: 'major', minor: 'minor', patch: 'patch' };

export function ConventionalChips({ message, onChange, disabled }: { message: string; onChange: (m: string) => void; disabled?: boolean }) {
  const h = parseHeader(message.split('\n')[0] ?? '');
  const items: MenuItem[] = COMMIT_TYPES.map((t) => ({
    label: t.type,
    after: <span className="cc-type-hint">{t.hint}</span>,
    meta: t.bump ?? undefined,
    checked: h?.type === t.type,
    onSelect: () => onChange(withHeader(message, { type: t.type })),
  }));
  return (
    <div className="cc-chips">
      <Menu
        label="Conventional type"
        className="cc-type-menu"
        triggerClassName={`cc-chip mono ${h ? 'is-set' : ''}`}
        trigger={
          <>
            {h?.type || 'type'}
            <Icon name="chevronDown" />
          </>
        }
        items={items}
      />
      <input
        className="control control-sm mono cc-scope"
        aria-label="Scope"
        placeholder="scope"
        spellCheck={false}
        maxLength={30}
        disabled={disabled}
        value={h?.scope ?? ''}
        onChange={(e) => onChange(withHeader(message, { scope: e.target.value.replace(/[()\s]/g, '').toLowerCase() }))}
      />
      <button
        type="button"
        className={`cc-breaking ${h?.breaking ? 'is-on' : ''}`}
        aria-pressed={!!h?.breaking}
        disabled={disabled}
        title="A breaking change: releases a major version"
        onClick={() => onChange(withHeader(message, { breaking: !h?.breaking }))}
      >
        ! breaking
      </button>
      <span className="spacer" />
      <span className="badge badge-info cc-badge">Conventional Commits</span>
    </div>
  );
}

export function ConventionalLint({ message, onChange }: { message: string; onChange: (m: string) => void }) {
  if (!message.trim()) return null;
  const scope = parseHeader(message.split('\n')[0] ?? '')?.scope ?? '';
  const l = lintMessage(message, scope);
  if (l.ok) {
    return (
      <p className="cc-ok fs-xs">
        <Icon name="check" />
        <span>Conventional Commits · {l.bump ? <>releases a <strong>{BUMP_LABEL[l.bump]}</strong> version</> : 'no release'}</span>
      </p>
    );
  }
  return (
    <div className="alert warning cc-lint" role="status">
      <Icon name="alert" />
      <div className="stack-sm">
        <span>{l.warnings.join(' ')}</span>
        {l.fix && (
          <div className="cc-fix">
            <span className="mono truncate">{l.fix.split('\n')[0]}</span>
            <Button size="sm" variant="secondary" onClick={() => onChange(l.fix!)}>
              Use this
            </Button>
          </div>
        )}
        <span className="fs-xs text-3">A warning, not a block: Commit still works.</span>
      </div>
    </div>
  );
}
