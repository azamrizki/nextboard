import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts are bundled locally (the hub's CSP only allows font-src 'self' data:).
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/outfit';
import './lib/theme';
import './lib/layout';
import { watchInstall } from './lib/install';
import { installContextMenus } from './lib/contextmenu';
import { installLongPress } from './lib/longpress';
import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/pages.css';
import './styles/chrome.css';
import './styles/agents.css';
import './styles/usage.css';
import './styles/host.css';
import './styles/net.css';
import './styles/uptime.css';
import './styles/db.css';
import './styles/db-dialogs.css';
import './styles/db-editors.css';
import './styles/db-grid.css';
import './styles/db-clip.css';
import './styles/db-distinct.css';
import './styles/vault.css';
import { App } from './App';

// a long press is a right-click (lib/longpress.ts), and a right-click opens the app's menu (lib/contextmenu.ts)
installLongPress();
installContextMenus();
// the browser offers the install once, early: kept for the Install button (lib/install.ts)
watchInstall();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
