// What agents wait on the owner for, outside a chat's own questions: credential and sudo requests
// (docs/API-vault.md) and database writes (docs/API-db.md, Agents). One list for the header's bell
// and for a chat's cards; each opens the dialog that approves it, as long as it waits.

import { useMemo } from 'react';
import { errorMessage } from '../api';
import { toast } from '../components/Toast';
import { dbApi } from '../db/api';
import { useDbRequests } from '../db/store';
import { agentApi, openCredentialRequest } from '../vault/agents';
import { useCredRequests } from '../vault/requests';

export interface WaitingRequest {
  id: string;
  kind: 'sudo' | 'credential' | 'database';
  /** "@neo asks to run a command as root" */
  title: string;
  /** The command or the SQL. */
  detail: string;
  why: string;
  /** Where: the machine, or the connection. */
  where: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
  expiresAt: string;
}

const who = (handle: string, agent: string) => (handle ? `@${handle.replace(/^@/, '')}` : agent || 'An agent');

/** Every request waiting, oldest first; with a session id, that console's only. */
export function useWaiting(sessionId?: string): WaitingRequest[] {
  const cred = useCredRequests();
  const db = useDbRequests();
  return useMemo(() => {
    const out: WaitingRequest[] = [];
    for (const r of cred) {
      if (r.state !== 'waiting' || (sessionId && r.sessionId !== sessionId)) continue;
      const sudo = r.kind === 'sudo';
      out.push({
        id: r.id,
        kind: sudo ? 'sudo' : 'credential',
        title: `${who(r.handle, r.agent)} ${sudo ? `asks to run a command as ${r.user || 'root'}` : 'asks to use a credential'}`,
        detail: r.command,
        why: r.why,
        where: r.target || r.machine,
        projectId: r.projectId,
        sessionId: r.sessionId,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      });
    }
    for (const r of db) {
      if (r.state !== 'waiting' || (sessionId && r.sessionId !== sessionId)) continue;
      out.push({
        id: r.id,
        kind: 'database',
        title: `${r.who || 'An agent'} asks to write to ${r.connection}`,
        detail: r.sql,
        why: r.why,
        where: r.connection,
        projectId: r.projectId,
        sessionId: r.sessionId ?? '',
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
      });
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [cred, db, sessionId]);
}

/** Opens the dialog that approves it (the vault's or the database's). */
export function reviewWaiting(w: WaitingRequest) {
  if (w.kind === 'database') void import('../db/Requests').then((m) => m.openDbRequest(w.id));
  else openCredentialRequest(w.id);
}

export async function denyWaiting(w: WaitingRequest): Promise<boolean> {
  try {
    if (w.kind === 'database') await dbApi.deny(w.id);
    else await agentApi.deny(w.id, '');
    return true;
  } catch (err) {
    toast.error(errorMessage(err));
    return false;
  }
}

/** "4 min left", "40 s left". */
export function timeLeft(expiresAt: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return s >= 60 ? `${Math.round(s / 60)} min left` : `${s} s left`;
}
