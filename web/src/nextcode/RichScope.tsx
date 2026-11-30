// Where a NextCode chat is, for what it opens (Rich.tsx): the console's place (machine, folder,
// project parts) and its host. In the Code view the host is given (NcViewHost, CodeStudio.tsx); on a
// board the chat makes its own from the board: a shell card or a web tile beside its card.

import { useContext, useMemo, type ReactNode } from 'react';
import { api, errorMessage } from '../api';
import { placeNear, DEFAULT_H, DEFAULT_W } from '../board/layout';
import { BoardEnvContext } from '../board/ui';
import { toast } from '../components/Toast';
import { useMachines, useProject, useSession } from '../store';
import { webNode } from '../web/model';
import { asPaste } from './rich';
import { NcHost, NcPlace, NcViewHost, placeOf, RichProvider, type ChatHost } from './Rich';

/** A new shell gets its typed text once it is up. */
export const TYPE_AFTER_MS = 1200;

export function RichScope({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const session = useSession(sessionId);
  const project = useProject(session?.projectId);
  const machines = useMachines();
  const view = useContext(NcViewHost);
  const env = useContext(BoardEnvContext);
  const machineId = session?.remoteMachineId || session?.machineId || 'local';
  const home = machines.find((m) => m.id === machineId)?.probe?.home ?? '';
  const place = useMemo(() => placeOf(session, project, home), [session, project, home]);

  const host = useMemo<ChatHost | null>(() => {
    if (!session) return null;
    if (view) return { runInTerminal: (text) => view.runInTerminal(text, session), previewUrl: (url) => view.previewUrl(url, session) };
    if (!env) return null;
    const { ctl } = env;
    /** Beside this chat's card, in the first free place. */
    const beside = (w: number, h: number) => {
      const me = ctl.nodes.find((n) => n.data.sessionId === session.id);
      const taken = ctl.nodes.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
      const c = me ? { x: me.x + me.w + 40 + w / 2, y: me.y + h / 2 } : env.viewCenter();
      return placeNear(taken, c, w, h);
    };
    return {
      runInTerminal: (text) => {
        const rect = beside(DEFAULT_W, DEFAULT_H);
        void ctl
          .spawn({
            preset: 'shell',
            name: 'Terminal',
            rect,
            ...(session.root ? { root: true, machineId: '', cwd: '' } : { partId: session.partId || undefined, machineId: session.remoteMachineId || session.machineId, cwd: session.remoteCwd || session.cwd }),
          })
          .then((s) => {
            if (!s) return;
            env.reveal(rect);
            // typed as one paste, not run: Enter is the owner's
            window.setTimeout(() => void api.sendInput(s.id, asPaste(text)).catch((err) => toast.error(`Could not type it into the terminal: ${errorMessage(err)}`)), TYPE_AFTER_MS);
          });
      },
      previewUrl: (url) => {
        const rect = beside(960, 640);
        const node = webNode(ctl, rect, url, { machineId, partId: session.partId || undefined });
        ctl.addNodes([node]);
        env.reveal(rect);
      },
    };
  }, [view, env, session, machineId]);

  return (
    <NcPlace.Provider value={place}>
      <NcHost.Provider value={host}>
        <RichProvider>{children}</RichProvider>
      </NcHost.Provider>
    </NcPlace.Provider>
  );
}
