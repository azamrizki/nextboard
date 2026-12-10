// Open the Git tab of a project's Code view, from anywhere in the app (the board's Git tile, the
// command palette): goes to the project's Code view and shows the tab there, focused. The editor's
// code loads only now, so the board's bundle does not grow.

import { splitRef } from '../../lib/parts';
import { codePath, navigate } from '../../lib/router';
import { store } from '../../store';
import type { GitTabShow } from './view';

export type { GitTabShow } from './view';

/**
 * Opens the Code view of the project with the Git tab focused. `projectId` is a project id, or a
 * part's ref "<project>~<part>" for that part; `repo` is a repository below the part's folder, as
 * the hub's `?repo=` names it ("" = the part's own); `view` is what the tab shows (All Commits by
 * default).
 */
export function openGitTab(projectId: string, opts: { view?: GitTabShow; repo?: string } = {}): void {
  const { projectId: pid, partId } = splitRef(projectId);
  const project = store.getState().projects[pid];
  navigate(codePath(pid));
  if (!project) return;
  void import('../../studio/code/workspace')
    .then(({ Workspace }) => Workspace.get(project).openGit({ ...(partId ? { part: partId } : {}), ...(opts.repo !== undefined ? { repo: opts.repo } : {}), show: opts.view ?? 'all' }))
    .catch(() => undefined);
}
