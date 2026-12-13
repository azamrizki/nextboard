// The OAuth consent page (docs/API-mcp-access.md §3.3): an MCP client asks to control NextBoard;
// the owner sees who it says it is and where the code goes, decides what it may do, and the
// browser goes back to the client.

import { useEffect, useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { setPageTitle } from '../lib/title';
import { AccessForm } from '../mcpaccess/AccessForm';
import { accessApi, type Access, type AuthRequest } from '../mcpaccess/model';

export function ConnectPage({ id }: { id: string }) {
  const [req, setReq] = useState<AuthRequest | null>(null);
  const [error, setError] = useState('');
  const [value, setValue] = useState<Access>({ name: '', groups: [], projects: [], confirm: 'changes' });
  const [busy, setBusy] = useState<'allow' | 'deny' | ''>('');
  const [done, setDone] = useState<'allowed' | 'denied' | ''>('');

  useEffect(() => {
    setPageTitle('Connect an app');
    accessApi
      .request(id)
      .then((r) => {
        setReq(r);
        setValue((v) => ({ ...v, name: r.client.name, groups: r.groups }));
      })
      .catch((err) => setError(errorMessage(err)));
  }, [id]);

  const decide = async (approve: boolean) => {
    setBusy(approve ? 'allow' : 'deny');
    setError('');
    try {
      const { redirect } = await accessApi.decide(id, approve, value);
      setDone(approve ? 'allowed' : 'denied');
      window.location.assign(redirect);
    } catch (err) {
      setError(errorMessage(err));
      setBusy('');
    }
  };

  const who = req ? (req.client.how === 'metadata' ? `${req.client.host} (metadata document)` : `registered by the app itself${req.client.host ? `, says ${req.client.host}` : ''}`) : '';

  return (
    <main className="connect-page">
      <section className="card connect-card" aria-labelledby="connect-title">
        <header className="connect-head">
          <span className="connect-logo" aria-hidden="true">
            {req?.client.name.slice(0, 1).toUpperCase() || '?'}
          </span>
          <div className="grow">
            <h1 id="connect-title" className="connect-title">
              {req ? `${req.client.name} wants to control NextBoard` : 'Connect an app'}
            </h1>
            {req && (
              <p className="fs-xs text-3">
                Client: {who} · code goes to <span className="mono">{req.redirectHost}</span>
              </p>
            )}
          </div>
        </header>
        {done ? (
          <div className="stack">
            <p>{done === 'allowed' ? `Allowed. Going back to ${req?.client.name ?? 'the app'}…` : 'Denied. Nothing was shared.'}</p>
            <p className="setting-hint">If nothing happens, go back to the app yourself: you can close this tab. Change or revoke the connection in Settings › MCP access.</p>
          </div>
        ) : req ? (
          <div className="stack">
            {req.loopback ? (
              <div className="alert warning">
                <Icon name="alertCircle" />
                <span>
                  The code goes to an app on a computer (<span className="mono">{req.redirectUri}</span>). Allow only if you just started this from {req.client.name} yourself.
                </span>
              </div>
            ) : req.client.how === 'registered' ? (
              <div className="alert">
                <Icon name="info" />
                <span>
                  Any app can register under any name: check that you just started this, and that the code goes where you expect (<span className="mono">{req.redirectUri}</span>).
                </span>
              </div>
            ) : null}
            <AccessForm value={value} onChange={setValue} asked={req.groups} nameLabel="Name in Settings" />
            {error && (
              <div className="alert" role="alert">
                <Icon name="alertCircle" />
                <span>{error}</span>
              </div>
            )}
            <footer className="connect-foot">
              <span className="fs-xs text-3 grow">You can change or revoke it in Settings › MCP access.</span>
              <Button variant="secondary" loading={busy === 'deny'} disabled={!!busy} onClick={() => void decide(false)}>
                Deny
              </Button>
              <Button variant="primary" icon="check" loading={busy === 'allow'} disabled={!!busy || !value.name.trim()} onClick={() => void decide(true)}>
                Allow
              </Button>
            </footer>
          </div>
        ) : error ? (
          <div className="alert" role="alert">
            <Icon name="alertCircle" />
            <span>{error}</span>
          </div>
        ) : (
          <p className="text-3">Loading…</p>
        )}
      </section>
    </main>
  );
}
