// Settings › MCP access (docs/API-mcp-access.md): NextBoard as an MCP server. The switch, the
// address, the connections (keys made here and apps that signed in with OAuth), the key dialog
// with its one-time key, and the last calls.

import { useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { SegmentedControl } from '../components/form';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { SwitchRow } from '../components/Switch';
import { toast } from '../components/Toast';
import { copyText } from '../lib/clipboard';
import { timeAgo } from '../lib/format';
import { AccessForm } from '../mcpaccess/AccessForm';
import { accessApi, GROUPS, insecureAddress, keyExamples, mcpUrl, reloadAccess, useAccess, type Access, type AccessCall, type Connection } from '../mcpaccess/model';
import { useProjects } from '../store';

const NEW_KEY: Access = { name: '', groups: [], projects: [], confirm: 'changes' };

const OUTCOME: Record<AccessCall['outcome'], { label: string; cls: string }> = {
  read: { label: 'read', cls: '' },
  done: { label: 'done', cls: 'badge-success' },
  asked: { label: 'asked to confirm', cls: 'badge-warning' },
  refused: { label: 'refused', cls: 'badge-danger' },
  failed: { label: 'failed', cls: 'badge-danger' },
  cancelled: { label: 'cancelled', cls: '' },
};

async function copy(text: string, what: string) {
  if (await copyText(text)) toast.success(`${what} copied`);
  else toast.error(`Could not copy the ${what.toLowerCase()}`);
}

function KeyDialog({ start, onClose }: { start: Connection | null; onClose: () => void }) {
  const [value, setValue] = useState<Access>(start ? { name: start.name, groups: start.groups, projects: start.projects, confirm: start.confirm } : NEW_KEY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState<{ name: string; key: string } | null>(null);
  const [tab, setTab] = useState('claude');

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      if (start) {
        await accessApi.update(start.id, value);
        void reloadAccess();
        onClose();
        return;
      }
      const r = await accessApi.createKey(value);
      void reloadAccess();
      setMade({ name: r.connection.name, key: r.key });
    } catch (err) {
      setError(errorMessage(err));
    }
    setBusy(false);
  };

  if (made) {
    const examples = keyExamples(mcpUrl(), made.key);
    const ex = examples.find((e) => e.id === tab) ?? examples[0];
    return (
      <Modal
        title={`Key for ${made.name}`}
        icon="key"
        size="md"
        onClose={onClose}
        footer={
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="stack">
          <div className="alert warning">
            <Icon name="alertCircle" />
            <span>Copy it now: NextBoard keeps only a hash and cannot show it again. Anyone with this key can do what you ticked.</span>
          </div>
          <div className="access-secret">
            <code className="mono" data-testid="mcp-key">
              {made.key}
            </code>
            <Button size="sm" icon="copy" onClick={() => void copy(made.key, 'Key')}>
              Copy
            </Button>
          </div>
          <SegmentedControl<string> value={ex.id} label="Client" size="sm" onChange={setTab} options={examples.map((e) => ({ value: e.id, label: e.label }))} />
          <div className="access-example">
            <pre className="mono">{ex.text}</pre>
            <Button size="sm" variant="ghost" iconOnly icon="copy" aria-label="Copy the example" onClick={() => void copy(ex.text, 'Example')} />
          </div>
          {ex.id === 'realtime' && (
            <p className="setting-hint">OpenAI’s servers call the hub for Realtime, so it needs an address they can reach (public HTTPS). Over Tailscale only, use a client that runs on your own devices.</p>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={start ? `Edit ${start.name}` : 'New MCP key'}
      icon="key"
      size="md"
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="check" loading={busy} disabled={!value.name.trim()} onClick={() => void save()}>
            {start ? 'Save' : 'Create key'}
          </Button>
        </>
      }
    >
      <AccessForm value={value} onChange={setValue} />
      {error && (
        <div className="alert" role="alert">
          <Icon name="alertCircle" />
          <span>{error}</span>
        </div>
      )}
    </Modal>
  );
}

function ConnectionRow({ c, onEdit, onRevoke }: { c: Connection; onEdit: () => void; onRevoke: () => void }) {
  const projects = useProjects();
  const revoked = !!c.revokedAt;
  const scope = !c.projects.length
    ? 'All projects'
    : c.projects.length > 2
      ? `${c.projects.length} projects`
      : c.projects.map((id) => projects.find((p) => p.id === id)?.name ?? id).join(', ');
  const sub =
    c.kind === 'oauth'
      ? `${c.client?.host || c.client?.name || 'app'}${c.redirectHost ? ` → ${c.redirectHost}` : ''}`
      : c.hint ?? '';
  return (
    <li className={`access-row ${revoked ? 'is-revoked' : ''}`} aria-label={c.name}>
      <div className="access-who">
        <div className="fs-sm access-name">
          {c.name}
          {c.kind === 'oauth' && <span className="badge badge-info">OAuth</span>}
          {revoked && <span className="badge">revoked</span>}
        </div>
        <div className="fs-xs text-3 mono truncate">{sub}</div>
      </div>
      <div className="access-chips" aria-label="It may">
        <span className="access-chip">Read</span>
        {GROUPS.map((g) => (
          <span key={g.id} className={`access-chip ${c.groups.includes(g.id) ? '' : 'is-off'}`}>
            {g.label}
          </span>
        ))}
      </div>
      <div className="fs-xs text-2 access-scope">
        {scope}
        <div className="text-3">confirm: {c.confirm === 'risky' ? 'risky only' : c.confirm === 'all' ? 'every call' : 'changes'}</div>
      </div>
      <div className="fs-xs access-used">
        {revoked ? `revoked ${timeAgo(c.revokedAt)}` : c.lastUsedAt ? timeAgo(c.lastUsedAt) : 'never used'}
        {c.lastIp && !revoked && <div className="text-3 mono">{c.lastIp}</div>}
      </div>
      <div className="access-actions">
        {!revoked && (
          <>
            <Button size="sm" variant="ghost" iconOnly icon="pencil" aria-label={`Edit ${c.name}`} onClick={onEdit} />
            <Button size="sm" variant="ghost" iconOnly icon="trash" aria-label={`Revoke ${c.name}`} onClick={onRevoke} />
          </>
        )}
      </div>
    </li>
  );
}

export function McpAccessPane() {
  const { state, error } = useAccess();
  const [editing, setEditing] = useState<Connection | 'new' | null>(null);
  const [revoking, setRevoking] = useState<Connection | null>(null);
  const url = mcpUrl();
  const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
  const local = `http://127.0.0.1:${port}/mcp`;

  const toggle = async (on: boolean) => {
    try {
      await accessApi.setEnabled(on);
      void reloadAccess();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <div className="settings-cards">
      <section className="card settings-card" aria-labelledby="access-title">
        <h3 id="access-title" className="section-title">
          NextBoard as an MCP server
        </h3>
        <p className="setting-hint">
          Lets an MCP client control NextBoard: a voice app on GPT Realtime, Claude, Codex, Cursor or another harness can see projects and agents, give orders to agents and the lead, use git and run commands. Each client
          signs in on its own: with OAuth (it opens a NextBoard page where you approve it), or with a key you make here. Anything that changes something waits for a spoken yes.
        </p>
        <SwitchRow checked={!!state?.enabled} onChange={(on) => void toggle(on)} title="Allow MCP clients" disabled={!state} />
        {state?.enabled && (
          <>
            <div className="access-urls">
              <div className="access-url">
                <span className="field-label">Address</span>
                <code className="mono">{url}</code>
                <span className={`badge ${window.location.protocol === 'https:' ? 'badge-success' : ''}`}>{window.location.protocol === 'https:' ? 'HTTPS' : 'HTTP'}</span>
                <Button size="sm" icon="copy" onClick={() => void copy(url, 'Address')}>
                  Copy
                </Button>
              </div>
              {local !== url && (
                <div className="access-url">
                  <span className="field-label">On This PC</span>
                  <code className="mono text-3">{local}</code>
                  <span className="badge">this PC only</span>
                  <Button size="sm" variant="ghost" iconOnly icon="copy" aria-label="Copy the address on This PC" onClick={() => void copy(local, 'Address')} />
                </div>
              )}
            </div>
            {insecureAddress() && (
              <div className="alert warning">
                <Icon name="alertCircle" />
                <span>This address is plain HTTP and not on this computer: tokens and keys cross the network in the clear, and some clients refuse OAuth without HTTPS. Use HTTPS (nginx or tailscale serve) where you can.</span>
              </div>
            )}
            <p className="setting-hint">Transport: Streamable HTTP. A client that supports MCP sign-in (OAuth 2.1) needs only the address. Others send a key as <span className="mono">Authorization: Bearer nbk_…</span>.</p>
          </>
        )}
        {error && !state && (
          <div className="alert" role="alert">
            <Icon name="alertCircle" />
            <span>{error}</span>
          </div>
        )}
      </section>

      {state?.enabled && (
        <section className="card settings-card" aria-labelledby="access-conns">
          <div className="mcp-head">
            <div>
              <h3 id="access-conns" className="section-title">
                Connections
              </h3>
              <p className="setting-hint">Keys you made and apps that signed in. One per client, so you can revoke one alone.</p>
            </div>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing('new')}>
              New key
            </Button>
          </div>
          {state.connections.length === 0 && <p className="list-msg">No connections yet.</p>}
          <ul className="plain access-list">
            {state.connections.map((c) => (
              <ConnectionRow key={c.id} c={c} onEdit={() => setEditing(c)} onRevoke={() => setRevoking(c)} />
            ))}
          </ul>
        </section>
      )}

      {state?.enabled && (
        <section className="card settings-card" aria-labelledby="access-calls">
          <h3 id="access-calls" className="section-title">
            Recent calls
          </h3>
          {state.calls.length === 0 ? (
            <p className="list-msg">No calls yet.</p>
          ) : (
            <ul className="plain access-calls">
              {state.calls.slice(0, 50).map((c, i) => (
                <li key={`${c.at}-${i}`} className="access-call">
                  <span className="text-3 fs-xs">{timeAgo(c.at)}</span>
                  <span className="fs-xs truncate">{c.connection}</span>
                  <span className="mono fs-xs">{c.tool}</span>
                  <span className="fs-xs text-2 truncate" title={c.summary}>
                    {c.summary}
                  </span>
                  <span className={`badge ${OUTCOME[c.outcome].cls}`}>{OUTCOME[c.outcome].label}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {editing && <KeyDialog start={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {revoking && (
        <ConfirmDialog
          title={`Revoke ${revoking.name}?`}
          confirmLabel="Revoke"
          danger
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await accessApi.revoke(revoking.id);
            void reloadAccess();
          }}
        >
          <p>It stops working at once: {revoking.kind === 'key' ? 'the key' : 'the app’s tokens'} can no longer reach NextBoard. A client that needs access again must sign in again or get a new key.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
