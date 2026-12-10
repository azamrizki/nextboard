// Settings › Skills (docs/API-agents.md §31): skills set once in the hub that reach every agent at
// launch, the way Settings › MCP servers does tools: NextBoard's built-in ones (read only, they
// follow NextBoard's updates), your own (the folder NextCode's skills were kept in) and, to look
// at, the ones a project keeps in .claude/skills, which the CLIs load by themselves. Each skill
// has a switch for every agent, and an agent may be set On or Off apart from it.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { kitApi, type NcSkill } from '../nextcode/api';
import { Markdown } from '../nextcode/Items';
import { SkillDialog } from './NextCodeKit';
import { SKILL_AGENT_HOW, SKILL_AGENT_LABEL, skillsHubApi, type HubSkill, type SkillAgentKind, type SkillSetting, type SkillSource } from './skillsHub';
import '../styles/conventional.css';

const SOURCE_LABEL: Record<SkillSource, string> = { builtin: 'Built-in', yours: 'Yours', project: 'Project' };
const SOURCE_BADGE: Record<SkillSource, string> = { builtin: 'badge-info', yours: '', project: 'badge-success' };

type Filter = 'all' | SkillSource;

export function SkillsPane() {
  const [items, setItems] = useState<HubSkill[] | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<HubSkill | null>(null);
  const [editing, setEditing] = useState<NcSkill | 'new' | null>(null);
  const load = useCallback(() => {
    skillsHubApi
      .list()
      .then((r) => setItems(r.items))
      .catch((err) => toast.error(`Could not read the skills: ${errorMessage(err)}`));
  }, []);
  useEffect(load, [load]);

  const count = (s: SkillSource) => (items ?? []).filter((x) => x.source === s).length;
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (items ?? []).filter((s) => (filter === 'all' || s.source === filter) && (!t || s.name.includes(t) || s.description.toLowerCase().includes(t)));
  }, [items, filter, q]);
  const current = open ? (items?.find((s) => s.source === open.source && s.name === open.name && s.projectId === open.projectId) ?? open) : null;

  const toggle = async (s: HubSkill, enabled: boolean) => {
    try {
      const next = await skillsHubApi.setState(s.name, { enabled });
      setItems((cur) => cur?.map((x) => (x.source === s.source && x.name === s.name ? next : x)) ?? cur);
    } catch (err) {
      toast.error(`Could not change ${s.name}: ${errorMessage(err)}`);
    }
  };

  return (
    <div className="settings-cards">
      <p className="settings-intro">
        Skills every agent gets at launch: how to do a kind of task. Set once here; switching agents keeps them. Nothing is written to a CLI’s own config. Agents already running get
        changes when they restart.
      </p>
      <section className="card settings-card" aria-label="Skills">
        <div className="skills-toolbar">
          <div className="input-group has-lead">
            <span className="ig-lead">
              <Icon name="search" />
            </span>
            <input className="control control-sm" placeholder="Search skills" aria-label="Search skills" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <SegmentedControl<Filter>
            size="sm"
            label="Show"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: `All ${items?.length ?? ''}` },
              { value: 'builtin', label: `Built-in ${count('builtin')}` },
              { value: 'yours', label: `Yours ${count('yours')}` },
              { value: 'project', label: `Project ${count('project')}` },
            ]}
          />
          <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing('new')}>
            Add skill
          </Button>
        </div>
        {items === null ? (
          <div className="list-msg" role="status">
            <span className="spinner" aria-hidden="true" /> Loading…
          </div>
        ) : shown.length === 0 ? (
          <div className="list-msg">{items.length ? 'Nothing matches.' : 'No skill yet.'}</div>
        ) : (
          <ul className="plain skills-table" aria-label="Skills">
            {shown.map((s) => (
              <SkillRow key={`${s.source}:${s.projectId ?? ''}:${s.path}`} skill={s} onOpen={() => setOpen(s)} onToggle={(v) => void toggle(s, v)} />
            ))}
          </ul>
        )}
        <p className="setting-hint">
          A struck-out agent does not get the skill; a yellow edge marks an agent set apart from the switch. Gemini CLI and the other CLIs have no way to take skills at launch. A project’s
          skills come from its .claude/skills and are loaded by Claude Code, Codex and OpenCode themselves; the skills of a CLI login (~/.claude/skills) stay in the Skills studio.
        </p>
      </section>
      {current && (
        <SkillDetail
          skill={current}
          onClose={() => setOpen(null)}
          onChanged={(next) => setItems((cur) => cur?.map((x) => (x.source === next.source && x.name === next.name ? next : x)) ?? cur)}
          onEdit={async () => {
            try {
              setEditing(await kitApi.skill(current.name));
            } catch (err) {
              toast.error(errorMessage(err));
            }
          }}
          onReload={(name) => {
            load();
            setOpen(name ? { ...current, name, source: 'yours' } : null);
          }}
        />
      )}
      {editing && (
        <SkillDialog
          skill={editing === 'new' ? null : editing}
          taken={(items ?? []).filter((s) => s.source !== 'project').map((s) => s.name)}
          onClose={(saved) => {
            setEditing(null);
            if (saved) load();
          }}
        />
      )}
    </div>
  );
}

function AgentChips({ skill }: { skill: HubSkill }) {
  return (
    <span className="skill-agents" aria-label="Agents">
      {(Object.keys(skill.agents) as SkillAgentKind[]).map((k) => {
        const a = skill.agents[k]!;
        return (
          <span
            key={k}
            className={`skill-agent-chip ${a.on ? '' : 'is-off'} ${a.setting !== 'inherit' ? 'is-override' : ''}`}
            title={`${SKILL_AGENT_LABEL[k]}: ${a.on ? 'gets it' : 'does not get it'}${a.setting !== 'inherit' ? ' (set for this agent)' : ''}`}
          >
            {SKILL_AGENT_LABEL[k]}
          </span>
        );
      })}
    </span>
  );
}

function SkillRow({ skill, onOpen, onToggle }: { skill: HubSkill; onOpen: () => void; onToggle: (v: boolean) => void }) {
  return (
    <li className={`skill-row ${skill.enabled ? '' : 'is-off'}`}>
      <button type="button" className="skill-row-main" onClick={onOpen}>
        <span className="skill-row-title">
          <span className="mono skill-row-name">{skill.name}</span>
          {skill.version ? <span className="badge">v{skill.version}</span> : null}
          <span className={`badge ${SOURCE_BADGE[skill.source]}`}>
            {skill.source === 'builtin' && <Icon name="lock" />}
            {SOURCE_LABEL[skill.source]}
          </span>
          {skill.projectName && <span className="fs-xs text-3">· {skill.projectName}{skill.partName && skill.partName !== skill.projectName ? ` · ${skill.partName}` : ''} · .claude/skills</span>}
        </span>
        <span className="skill-row-desc">{skill.description || 'No description'}</span>
      </button>
      <AgentChips skill={skill} />
      {skill.source === 'project' ? (
        <span className="fs-xs text-3">Read only</span>
      ) : (
        <button type="button" role="switch" className="switch" aria-checked={skill.enabled} aria-label={`${skill.name} for every agent`} onClick={() => onToggle(!skill.enabled)}>
          <span className="switch-knob" aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

function SkillDetail({
  skill,
  onClose,
  onChanged,
  onEdit,
  onReload,
}: {
  skill: HubSkill;
  onClose: () => void;
  onChanged: (s: HubSkill) => void;
  onEdit: () => void;
  onReload: (openName?: string) => void;
}) {
  const [content, setContent] = useState<{ text: string; body: string } | null>(null);
  const [view, setView] = useState<'preview' | 'raw'>('preview');
  const [busy, setBusy] = useState('');
  const [removing, setRemoving] = useState(false);
  useEffect(() => {
    skillsHubApi
      .get(skill.source, skill.name, skill.projectId)
      .then((r) => setContent({ text: r.content, body: r.body }))
      .catch((err) => setContent({ text: `Could not read the skill: ${errorMessage(err)}`, body: '' }));
  }, [skill.source, skill.name, skill.projectId]);
  const project = skill.source === 'project';

  const set = async (what: string, state: Parameters<typeof skillsHubApi.setState>[1]) => {
    setBusy(what);
    try {
      onChanged(await skillsHubApi.setState(skill.name, state));
    } catch (err) {
      toast.error(`Could not change ${skill.name}: ${errorMessage(err)}`);
    } finally {
      setBusy('');
    }
  };
  const duplicate = async () => {
    setBusy('duplicate');
    try {
      const copy = await skillsHubApi.duplicate(skill.name);
      toast.success(`Copied to ${copy.name} in Yours: edit it there.`);
      onReload(copy.name);
    } catch (err) {
      toast.error(`Could not copy ${skill.name}: ${errorMessage(err)}`);
    } finally {
      setBusy('');
    }
  };

  return (
    <Modal
      title={skill.name}
      icon="book"
      size="lg"
      onClose={onClose}
      actions={
        !project && (
          <label className="row-gap fs-sm">
            On for every agent
            <button type="button" role="switch" className="switch" aria-checked={skill.enabled} aria-busy={busy === 'enabled' || undefined} onClick={() => void set('enabled', { enabled: !skill.enabled })}>
              <span className="switch-knob" aria-hidden="true" />
            </button>
          </label>
        )
      }
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="stack">
        <div className="row-gap wrap">
          <span className={`badge ${SOURCE_BADGE[skill.source]}`}>
            {skill.source === 'builtin' && <Icon name="lock" />}
            {SOURCE_LABEL[skill.source]}
          </span>
          {skill.version ? <span className="badge">v{skill.version} · follows NextBoard’s updates</span> : null}
          <SegmentedControl<'preview' | 'raw'>
            size="sm"
            label="View"
            value={view}
            onChange={setView}
            options={[
              { value: 'preview', label: 'Preview' },
              { value: 'raw', label: 'Raw' },
            ]}
          />
          <span className="spacer" />
          {skill.source === 'builtin' && (
            <Button size="sm" icon="copy" loading={busy === 'duplicate'} onClick={() => void duplicate()} title="A copy in Yours that you can change; this one stays as NextBoard has it">
              Duplicate to edit
            </Button>
          )}
          {skill.source === 'yours' && (
            <>
              <Button size="sm" icon="pencil" onClick={onEdit}>
                Edit
              </Button>
              <Button size="sm" variant="danger-ghost" iconOnly icon="trash" aria-label={`Remove the skill ${skill.name}`} onClick={() => setRemoving(true)} />
            </>
          )}
        </div>
        {content === null ? (
          <div className="list-msg" role="status">
            <span className="spinner" aria-hidden="true" /> Loading…
          </div>
        ) : view === 'raw' || !content.body ? (
          <pre className="hub-skill-text">{content.text}</pre>
        ) : (
          <div className="hub-skill-text">
            <p className="fs-xs text-3">{skill.description}</p>
            <Markdown text={content.body} />
          </div>
        )}
        <p className="fs-xs text-3 mono truncate" title={skill.path}>
          {skill.path}
        </p>
        <section aria-labelledby="skill-agents-title" className="stack-sm">
          <h3 id="skill-agents-title" className="section-title">
            Agents
          </h3>
          <p className="setting-hint">
            {project ? 'Claude Code, Codex and OpenCode load a project’s skills by themselves in that project; NextCode takes none of a project’s.' : 'Inherit follows the switch above.'}
          </p>
          <table className="skill-agents-table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>How it gets the skill</th>
                {!project && <th>Setting</th>}
                <th>Now</th>
              </tr>
            </thead>
            <tbody>
              {(Object.keys(skill.agents) as SkillAgentKind[]).map((k) => {
                const a = skill.agents[k]!;
                return (
                  <tr key={k}>
                    <td>{SKILL_AGENT_LABEL[k]}</td>
                    <td>
                      {project ? (
                        'Loads it from the project'
                      ) : (
                        <>
                          {SKILL_AGENT_HOW[k][0]}
                          <div className="fs-xs text-3">{k === 'claude' ? `/nextboard:${skill.name}` : SKILL_AGENT_HOW[k][1]}</div>
                        </>
                      )}
                    </td>
                    {!project && (
                      <td>
                        <SegmentedControl<SkillSetting>
                          size="sm"
                          label={`${skill.name} for ${SKILL_AGENT_LABEL[k]}`}
                          value={a.setting}
                          disabled={busy === k}
                          onChange={(v) => void set(k, { agents: { [k]: v } })}
                          options={[
                            { value: 'inherit', label: 'Inherit' },
                            { value: 'on', label: 'On' },
                            { value: 'off', label: 'Off' },
                          ]}
                        />
                      </td>
                    )}
                    <td className={a.on ? 'skill-now-on' : 'skill-now-off'}>{a.on ? 'On' : 'Off'}</td>
                  </tr>
                );
              })}
              <tr>
                <td>Gemini CLI and others</td>
                <td className="text-3">No way to pass skills at launch</td>
                {!project && <td className="text-3">—</td>}
                <td className="text-3">n/a</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
      {removing && (
        <ConfirmDialog
          title={`Remove ${skill.name}?`}
          confirmLabel="Remove skill"
          danger
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            await kitApi.deleteSkill(skill.name);
            onReload();
          }}
        >
          <p>The skill’s file is removed from the hub; no agent gets it from its next start.</p>
        </ConfirmDialog>
      )}
    </Modal>
  );
}
