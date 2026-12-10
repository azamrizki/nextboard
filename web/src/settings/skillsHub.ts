// Settings › Skills (docs/API-agents.md §31): the hub's skills, built in and the owner's, and
// which agent gets which. The owner's skills are written with /api/nextcode/skills (kitApi).

import { apiRequest } from '../api';
import type { NcSkill } from '../nextcode/api';
import type { Agent } from '../lib/types';

export type SkillSource = 'builtin' | 'yours' | 'project';
export type SkillAgentKind = 'nextcode' | 'claude' | 'codex' | 'opencode' | 'commit';
export type SkillSetting = 'inherit' | 'on' | 'off';

export interface SkillAgentState {
  setting: SkillSetting;
  on: boolean;
}

export interface HubSkill {
  name: string;
  source: SkillSource;
  description: string;
  path: string;
  version?: number;
  /** The Git panel's commit-message button follows it. */
  commit?: boolean;
  readOnly: boolean;
  enabled: boolean;
  agents: Partial<Record<SkillAgentKind, SkillAgentState>>;
  projectId?: string;
  projectName?: string;
  partName?: string;
}

export interface HubSkillList {
  items: HubSkill[];
  agents: SkillAgentKind[];
  builtinDir: string;
  yoursDir: string;
}

export interface SkillState {
  enabled?: boolean;
  agents?: Partial<Record<SkillAgentKind, SkillSetting>>;
}

const one = (name: string) => `/api/skills/hub/${encodeURIComponent(name)}`;

export const skillsHubApi = {
  list: () => apiRequest<HubSkillList>('GET', '/api/skills/hub'),
  get: (source: SkillSource, name: string, projectId?: string) =>
    apiRequest<{ skill: HubSkill; content: string; body: string }>(
      'GET',
      `/api/skills/hub/${source}/${encodeURIComponent(name)}${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`,
    ),
  setState: (name: string, state: SkillState) => apiRequest<HubSkill>('PUT', `${one(name)}/state`, state),
  duplicate: (name: string) => apiRequest<NcSkill>('POST', `${one(name)}/duplicate`, {}),
};

/** The built-in skill the commit boxes and the ✦ button follow. */
export const COMMIT_SKILL = 'conventional-commits';

export const SKILL_AGENT_LABEL: Record<SkillAgentKind, string> = {
  nextcode: 'NextCode',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  commit: 'Commit button',
};

/** How each agent gets a skill, as the hub delivers it. */
export const SKILL_AGENT_HOW: Record<SkillAgentKind, [string, string]> = {
  nextcode: ['Listed in its prompt, reads the file', 'every engine: Claude, Codex, API'],
  claude: ['A plugin of the hub (--plugin-dir)', '/nextboard:<name>'],
  codex: ['Listed in its developer instructions', 'reads the file with its shell'],
  opencode: ['Listed in its instructions', 'reads the file'],
  commit: ['The ✦ button of the Git panel', 'its rules and the lint under the message'],
};

/** settings.skills as the hub keeps it (no entry = on / inherit). */
export interface SkillsSettings {
  enabled?: Record<string, boolean>;
  agents?: Partial<Record<string, Record<string, 'on' | 'off'>>>;
}

/** Whether a skill reaches an agent kind: its own setting, else the skill's switch. */
export function skillOn(s: SkillsSettings | undefined, kind: SkillAgentKind, name: string): boolean {
  const v = s?.agents?.[kind]?.[name];
  if (v === 'on') return true;
  if (v === 'off') return false;
  return s?.enabled?.[name] ?? true;
}

/** The Settings › Skills kind of an agent, null for one that takes no skills at launch. */
export function skillKindOf(agent: Pick<Agent, 'id' | 'base' | 'source' | 'engine'>): SkillAgentKind | null {
  if (agent.engine) return 'nextcode';
  const base = agent.source === 'custom' || agent.base ? agent.base : agent.id;
  return base === 'claude' || base === 'codex' || base === 'opencode' ? base : null;
}
