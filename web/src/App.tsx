// Boot flow + routing.
//
//   GET /api/setup/status → needsSetup → /setup
//   else GET /api/auth/me  → 401 → /login, otherwise the app:
//   /  (Home: projects) · /p/:projectId/w/:workspaceId (board) · /p/:projectId/code (Code view) ·
//   /machines · /devices. A link /p/:projectId with no view asks where to go (home/OpenChoice.tsx).

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage, isStatus, setUnauthorizedHandler } from './api';
import { startAttention } from './agents/attention';
import { loadSettings } from './agents/settings';
import { AssistantHost } from './assistant/AssistantPanel';
import { AuthProvider } from './auth';
import { Button } from './components/Button';
import { ContextMenuHost } from './components/ContextMenuHost';
import { Icon } from './components/Icon';
import { Toaster } from './components/Toast';
import { UpdateReminder } from './components/UpdateReminder';
import { TabStatus } from './tab/TabStatus';
import { guardHubStorage, pageTitle, setInstance } from './lib/instance';
import { setPageTitle } from './lib/title';
import { isEntryLink, navigate, parseRoute, useEntryTaken, usePath } from './lib/router';
import type { Me } from './lib/types';
import { DevicesPage } from './pages/Devices';
import { EntryChoice, OpenChoiceHost } from './home/OpenChoice';
import { HomePage } from './pages/Home';
import { ConnectPage } from './pages/Connect';
import { LoginPage } from './pages/Login';
import { MachinesPage } from './pages/Machines';
import { SetupPage } from './pages/Setup';
import { store } from './store';
import { loadMemoryPage, memoryPageIfLoaded, prefetchGalaxy, preloadMemoryWhenIdle } from './memory/preload';
import { installMock, mockRequested } from './orch/api';
import { orchStore } from './orch/store';
import { chatsStore } from './chats/store';
import { studioStore } from './studio/store';
import { guiStore } from './gui/store';
import { resetVaultStore } from './vault/store';
import { installChime } from './usage/chime';
import { installTts } from './voice/tts';

type Boot =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'setup' }
  | { kind: 'login'; hubName: string }
  | { kind: 'authed'; me: Me };

// The board (React Flow + xterm + tiles) is the heaviest part of the app: load it on demand.
const BoardPage = lazy(() => import('./pages/Board').then((m) => ({ default: m.BoardPage })));
// The Code view: the project's editor full screen, on a board's context with no canvas drawn.
const CodeViewPage = lazy(() => import('./studio/code/CodeViewPage'));
const MemoryPageLazy = lazy(() => loadMemoryPage().then((m) => ({ default: m.MemoryPage })));
const SettingsPage = lazy(() => import('./pages/Settings').then((m) => ({ default: m.SettingsPage })));
const PrintPage = lazy(() => import('./studio/print/PrintPage'));
const CredentialRequests = lazy(() => import('./vault/Requests').then((m) => ({ default: m.CredentialRequests })));
const PasskeyRequests = lazy(() => import('./vault/PasskeyRequests').then((m) => ({ default: m.PasskeyRequests })));
const DbRequests = lazy(() => import('./db/Requests').then((m) => ({ default: m.DbRequests })));

const isAppPath = (p: string) => parseRoute(p).page !== 'unknown';

/** The memory page, without the wait for Suspense when its code is here already (memory/preload.ts).
 *  Which of the two is kept while it is open: a switch would start the page again. */
function MemoryRoute({ projectId }: { projectId?: string }) {
  const [Page] = useState(() => memoryPageIfLoaded()?.MemoryPage ?? MemoryPageLazy);
  return <Page projectId={projectId} />;
}

function PageLoading() {
  return (
    <div className="center-msg full" role="status">
      <span className="spinner" aria-hidden="true" />
      Loading…
    </div>
  );
}

export function App() {
  const path = usePath();
  // a link with no view, once answered, is the board page's (home/OpenChoice.tsx EntryChoice)
  const entryTaken = useEntryTaken();
  const [boot, setBoot] = useState<Boot>({ kind: 'loading' });
  // Page the user asked for before being sent to /login; restored after login.
  const returnTo = useRef(
    isAppPath(window.location.pathname) ? window.location.pathname + window.location.search : '/',
  );

  const runBoot = useCallback(async () => {
    try {
      const st = await api.setupStatus();
      setInstance(st.instance, st.defaultInstance, st.hubName);
      setPageTitle(pageTitle());
      // this origin was another hub's before (a removed instance's port): its storage goes
      if (await guardHubStorage(st.hubId)) {
        window.location.reload();
        return;
      }
      if (st.needsSetup) {
        setBoot({ kind: 'setup' });
        return;
      }
      try {
        const me = await api.me({ noRedirect: true });
        setBoot({ kind: 'authed', me });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setBoot({ kind: 'login', hubName: st.hubName });
          return;
        }
        throw err;
      }
    } catch (err) {
      setBoot({ kind: 'error', message: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    // opened on the memory page: its code comes while the hub is asked who is there
    if (parseRoute(window.location.pathname).page === 'memory') void loadMemoryPage().catch(() => undefined);
    void runBoot();
  }, [runBoot]);

  // Any 401 while using the app (expired cookie, revoked device) → login screen.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      store.reset();
      setBoot((b) => (b.kind === 'login' ? b : { kind: 'login', hubName: '' }));
      void runBoot(); // re-check (fills in the hub name for the login screen)
    });
  }, [runBoot]);

  // Keep the URL consistent with the boot state.
  useEffect(() => {
    if (boot.kind === 'setup' && path !== '/setup') navigate('/setup' + window.location.search, true);
    else if (boot.kind === 'login' && path !== '/login') {
      if (isAppPath(path)) returnTo.current = path + window.location.search;
      navigate('/login', true);
    } else if (boot.kind === 'authed' && !isAppPath(path)) {
      navigate(returnTo.current, true);
      returnTo.current = '/';
    }
  }, [boot.kind, path]);

  // Live events only while authenticated.
  useEffect(() => {
    if (boot.kind !== 'authed') return;
    // dev flag (localStorage nb.orchMock / ?orchmock=1): Phase 6 endpoints served in-browser
    if (mockRequested()) void installMock();
    orchStore.install();
    chatsStore.install();
    studioStore.install();
    guiStore.install();
    store.connect();
    const stopChime = installChime();
    const stopTts = installTts();
    void loadSettings();
    api
      .profiles()
      .then((list) => store.seedProfiles(list))
      .catch((err) => isStatus(err, 404) && store.seedProfiles([]));
    const stopAttention = startAttention();
    const stopPreload = preloadMemoryWhenIdle();
    return () => {
      stopPreload();
      stopAttention();
      stopChime();
      stopTts();
      store.reset();
      orchStore.reset();
      chatsStore.reset();
      studioStore.reset();
      guiStore.reset();
      resetVaultStore();
    };
  }, [boot.kind]);

  // The memory page's data comes while its code does, however the page was opened. A layout
  // effect: it runs before the page's own effects, which take this answer.
  const page = parseRoute(path).page;
  useLayoutEffect(() => {
    if (boot.kind === 'authed' && page === 'memory') prefetchGalaxy();
  }, [boot.kind, page]);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* the session may already be gone */
    }
    store.reset();
    setBoot({ kind: 'login', hubName: '' });
    void runBoot();
  }, [runBoot]);

  return (
    <>
      {renderBoot()}
      <ContextMenuHost />
      <Toaster />
    </>
  );

  function renderBoot() {
    switch (boot.kind) {
      case 'loading':
        return (
          <div className="center-msg full" role="status">
            <span className="spinner" aria-hidden="true" />
            Connecting to your hub…
          </div>
        );
      case 'error':
        return (
          <div className="center-msg full">
            <div className="auth-card">
              <div className="empty-state">
                <span className="empty-icon">
                  <Icon name="alertCircle" />
                </span>
                <h2>Can’t reach the hub</h2>
                <p>{boot.message}. Check that the NextBoard service is running, then try again.</p>
                <Button variant="primary" icon="refresh" onClick={() => void runBoot()}>
                  Retry connection
                </Button>
              </div>
            </div>
          </div>
        );
      case 'setup':
        return <SetupPage onDone={() => void runBoot()} />;
      case 'login':
        return <LoginPage hubName={boot.hubName} onDone={() => void runBoot()} />;
      case 'authed': {
        const route = parseRoute(path);
        return (
          <AuthProvider me={boot.me} onLogout={logout}>
            {route.page !== 'print' && <UpdateReminder />}
            {route.page !== 'print' && <TabStatus projectId={'projectId' in route ? route.projectId : undefined} />}
            {route.page === 'print' ? (
              <Suspense fallback={<PageLoading />}>
                <PrintPage kind={route.kind} docId={route.docId} versionId={route.versionId} />
              </Suspense>
            ) : route.page === 'machines' ? (
              <MachinesPage />
            ) : route.page === 'devices' ? (
              <DevicesPage />
            ) : route.page === 'connect' ? (
              <ConnectPage id={route.id} />
            ) : route.page === 'memory' ? (
              <Suspense fallback={<PageLoading />}>
                <MemoryRoute projectId={route.projectId} />
              </Suspense>
            ) : route.page === 'settings' ? (
              <Suspense fallback={<PageLoading />}>
                <SettingsPage pane={route.pane} />
              </Suspense>
            ) : route.page === 'board' ? (
              <Suspense fallback={<PageLoading />}>
                {!route.workspaceId && !entryTaken && isEntryLink(route.projectId) ? (
                  <EntryChoice projectId={route.projectId} />
                ) : (
                  <BoardPage projectId={route.projectId} workspaceId={route.workspaceId} />
                )}
              </Suspense>
            ) : route.page === 'code' ? (
              <Suspense fallback={<PageLoading />}>
                <CodeViewPage projectId={route.projectId} />
              </Suspense>
            ) : (
              <HomePage />
            )}
            {route.page !== 'print' && <OpenChoiceHost />}
            {route.page !== 'print' && <AssistantHost />}
            {route.page !== 'print' && (
              <Suspense fallback={null}>
                <CredentialRequests />
                <PasskeyRequests />
                <DbRequests />
              </Suspense>
            )}
          </AuthProvider>
        );
      }
    }
  }
}
