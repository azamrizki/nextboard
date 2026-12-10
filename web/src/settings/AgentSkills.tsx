// An agent's skills (docs/API-agents.md §31), in its details dialog: every hub skill with Inherit /
// On / Off for this kind of agent, the same settings as the Agents table of Settings › Skills,
// seen from the agent's side.

import { useEffect, useState } from 'react';
import { errorMessage } from '../api';
import { SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { toast } from '../components/Toast';
import { Link } from '../lib/router';
import type { Agent } from '../lib/types';
import { SKILL_AGENT_LABEL, skillKindOf, skillsHubApi, type HubSkill, type SkillSetting } from './skillsHub';
import '../styles/conventional.css';

export function AgentSkills({ agent }: { agent: Agent }) {
  const kind = skillKindOf(agent);
  const [items, setItems] = useState<HubSkill[] | null>(null);
  useEffect(() => {
    if (!kind) return;
    skillsHubApi
      .list()
      .then((r) => setItems(r.items.filter((s) => s.source !== 'project' && s.agents[kind])))
      .catch((err) => toast.error(`Could not read the skills: ${errorMessage(err)}`));
  }, [kind]);

  const set = async (s: HubSkill, v: SkillSetting) => {
    if (!kind) return;
    try {
      const next = await skillsHubApi.setState(s.name, { agents: { [kind]: v } });
      setItems((cur) => cur?.map((x) => (x.name === s.name ? next : x)) ?? cur);
    } catch (err) {
      toast.error(`Could not change ${s.name}: ${errorMessage(err)}`);
    }
  };
  const resetAll = async () => {
    for (const s of items ?? []) if (kind && s.agents[kind]?.setting !== 'inherit') await set(s, 'inherit');
  };

  return (
    <section className="form-section" aria-labelledby="agent-skills-title">
      <div className="row-gap">
        <h3 className="section-title grow" id="agent-skills-title">
          Skills for this agent
        </h3>
        {kind && items?.some((s) => s.agents[kind]?.setting !== 'inherit') && (
          <button type="button" className="link-btn fs-sm" onClick={() => void resetAll()}>
            Reset all to Inherit
          </button>
        )}
      </div>
      {!kind ? (
        <p className="setting-hint">This CLI has no way to take skills at launch: it gets none from the hub.</p>
      ) : (
        <>
          <p className="setting-hint">
            Inherit = as set in <Link to="/settings/skills">Settings › Skills</Link>.{' '}
            {kind === 'claude' ? 'Claude Code gets them as the hub’s plugin: /nextboard:<name> or on its own.' : `${SKILL_AGENT_LABEL[kind]} is told of them at launch.`}
          </p>
          {items === null ? (
            <div className="list-msg" role="status">
              <span className="spinner" aria-hidden="true" /> Loading…
            </div>
          ) : items.length === 0 ? (
            <div className="list-msg">No skill yet.</div>
          ) : (
            <ul className="plain skills-table" aria-label="Skills">
              {items.map((s) => {
                const a = s.agents[kind]!;
                return (
                  <li key={s.name} className="skill-row">
                    <span className="skill-row-main">
                      <span className="skill-row-title">
                        <span className="mono skill-row-name">{s.name}</span>
                        <span className={`badge ${s.source === 'builtin' ? 'badge-info' : ''}`}>{s.source === 'builtin' ? 'Built-in' : 'Yours'}</span>
                      </span>
                      <span className="skill-row-desc">{s.description}</span>
                    </span>
                    <SegmentedControl<SkillSetting>
                      size="sm"
                      label={`${s.name} for ${agent.name}`}
                      value={a.setting}
                      onChange={(v) => void set(s, v)}
                      options={[
                        { value: 'inherit', label: 'Inherit' },
                        { value: 'on', label: 'On' },
                        { value: 'off', label: 'Off' },
                      ]}
                    />
                    <span className={a.on ? 'skill-now-on' : 'skill-now-off'}>{a.on ? 'On' : 'Off'}</span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="setting-hint row-gap">
            <Icon name="info" />
            Running consoles keep the skills they started with; a change applies when they restart. The skills of the login itself are not touched here.
          </p>
        </>
      )}
    </section>
  );
}
