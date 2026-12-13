// What a connection may do: its groups, its projects and what waits for a spoken yes. Shared by
// the key dialog of Settings › MCP access and the OAuth consent page.

import { Checkbox, SegmentedControl, TextField } from '../components/form';
import { useProjects } from '../store';
import { CONFIRM_HINT, CONFIRM_LEVELS, GROUPS, READ_HINT, type Access, type AccessGroup, type ConfirmLevel } from './model';

export function AccessForm({ value, onChange, asked, nameLabel = 'Name' }: { value: Access; onChange: (a: Access) => void; asked?: AccessGroup[]; nameLabel?: string }) {
  const projects = useProjects().filter((p) => !p.archivedAt);
  const patch = (p: Partial<Access>) => onChange({ ...value, ...p });
  const toggle = (g: AccessGroup, on: boolean) => patch({ groups: on ? [...value.groups, g] : value.groups.filter((x) => x !== g) });
  return (
    <div className="stack">
      <TextField label={nameLabel} value={value.name} maxLength={80} onChange={(e) => patch({ name: e.target.value })} />
      <div className="field">
        <span className="field-label">It may</span>
        <ul className="plain access-groups" aria-label="What it may do">
          <li className="access-group">
            <Checkbox checked disabled onChange={() => undefined} label={<span className="access-group-name">Read</span>} />
            <span className="badge">always</span>
            <p className="fs-xs text-3">{READ_HINT}</p>
          </li>
          {GROUPS.map((g) => (
            <li key={g.id} className="access-group">
              <Checkbox checked={value.groups.includes(g.id)} onChange={(on) => toggle(g.id, on)} label={<span className="access-group-name">{g.label}</span>} />
              {asked?.includes(g.id) && <span className="badge badge-info">asked</span>}
              {g.always && <span className="badge badge-warning">always confirmed</span>}
              <p className="fs-xs text-3">{g.hint}</p>
            </li>
          ))}
        </ul>
      </div>
      <div className="field">
        <span className="field-label">Projects</span>
        <SegmentedControl<'all' | 'some'>
          value={value.projects.length ? 'some' : 'all'}
          label="Projects"
          size="sm"
          onChange={(v) => patch({ projects: v === 'all' ? [] : projects.slice(0, 1).map((p) => p.id) })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'some', label: 'Only these' },
          ]}
        />
        {value.projects.length > 0 && (
          <div className="mcp-projects">
            {projects.map((p) => (
              <Checkbox
                key={p.id}
                checked={value.projects.includes(p.id)}
                label={p.name}
                onChange={(on) => {
                  const next = on ? [...value.projects, p.id] : value.projects.filter((x) => x !== p.id);
                  if (next.length) patch({ projects: next });
                }}
              />
            ))}
          </div>
        )}
      </div>
      <div className="field">
        <span className="field-label">Confirm by voice before</span>
        <SegmentedControl<ConfirmLevel> value={value.confirm} label="Confirm by voice before" size="sm" onChange={(confirm) => patch({ confirm })} options={CONFIRM_LEVELS} />
        <span className="setting-hint">{CONFIRM_HINT}</span>
      </div>
    </div>
  );
}
