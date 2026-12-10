// What the Git tab does to a repository: every action of its toolbar and menus, the dialogs they
// ask with, and the menus themselves (a branch, a remote branch, a tag, a stash, a commit). A
// destructive action (reset --hard, a forced delete, a remote branch, a tag, a dropped stash)
// asks in a dialog first. Each action ends by reading the repository again (refreshGit), which
// moves gitVersion, so the refs and the commit list read again too.

import { useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import type { MenuEntry } from '../../components/Menu';
import { toast } from '../../components/Toast';
import { copyAndTell } from '../../lib/contextmenu';
import { gitApi, type GitOpStatus, type GitPullMode, type GitRefBranch, type GitRefs, type GitStashRef, type GitTagRef } from '../../studio/api';
import { waitJob } from '../../studio/store';
import type { GitCommit, GitTarget } from '../../studio/types';
import type { Job } from '../../orch/types';
import { gitError, jobSummary } from '../common';
import { DeleteBranchDialog, MergeDialog, NameDialog, RebaseDialog, StashDialog, UpstreamDialog, type MergeStrategy } from './dialogs';
import { otherBranches, trackingName } from './model';

type Ask =
  | { kind: 'branch'; at?: GitCommit }
  | { kind: 'tag'; at: GitCommit }
  | { kind: 'rename'; name: string }
  | { kind: 'upstream'; branch: GitRefBranch }
  | { kind: 'delete'; name: string }
  | { kind: 'deleteRemote'; remote: string; name: string }
  | { kind: 'deleteTag'; name: string }
  | { kind: 'drop'; stash: GitStashRef }
  | { kind: 'hard'; commit: GitCommit }
  | { kind: 'merge'; from: string }
  | { kind: 'rebase'; onto: string }
  | { kind: 'stash' };

export interface GitTabHost {
  target: GitTarget;
  st: GitOpStatus | null;
  refs: GitRefs | null;
  refresh(): unknown;
  /** Unsaved edits go to disk before git touches the files. */
  saveAll(): Promise<unknown>;
  /** After a merge, rebase, pull or stash that stopped on conflicts. */
  onConflicts(): void;
  /** Compare a commit with the working tree or with HEAD (the details show it). */
  compare(c: GitCommit, withWorkTree: boolean): void;
}

const short = (hash: string) => hash.slice(0, 7);

/** A dialog's success toast, once its action is done. */
const said = (message: string) => () => void toast.success(message);

export function useGitActions(h: GitTabHost) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState('');
  const t = h.target;
  const current = h.st?.branch ?? '';
  const remotes = (h.refs?.remotes ?? []).map((r) => r.name);
  const changed = h.st?.changed ?? h.st?.files?.length ?? 0;

  const after = (st: GitOpStatus | unknown) => {
    const s = st as GitOpStatus | null;
    if (s && typeof s === 'object' && 'conflicts' in s && s.conflicts > 0) {
      toast.info('Git stopped on conflicts. Settle them, then Continue.');
      h.onConflicts();
    }
  };

  /** One action: busy while it runs, its toast after, the repository read again. */
  const act = async (name: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(name);
    try {
      await h.saveAll();
      after(await fn());
      if (done) toast.success(done);
    } catch (err) {
      toast.error(gitError(err));
    } finally {
      setBusy('');
      void h.refresh();
    }
  };

  /** A job (push, pull, fetch, a remote delete, a tag push): waits for it and says how it went. */
  const job = (name: string, start: () => Promise<Job>) =>
    act(name, async () => {
      const j = await waitJob((await start()).id);
      const { ok, text } = jobSummary(j);
      if (ok) toast.success(text);
      else toast.error(text);
      if (j.code === 'conflicts') h.onConflicts();
    });

  /** A dialog's own action: the dialog shows the error and stays open; done, the repository is read again. */
  const inDialog = async <T,>(fn: () => Promise<T>) => {
    await h.saveAll();
    const r = await fn();
    after(r);
    void h.refresh();
    return r;
  };

  const a = {
    busy,
    checkout: (name: string) => void act('checkout', () => gitApi.switchBranch(t, name), `On ${name}.`),
    checkoutTracking: (ref: string) => void act('checkout', () => gitApi.createBranch(t, trackingName(ref, remotes), true, ref, true), `On ${trackingName(ref, remotes)}, tracking ${ref}.`),
    checkoutDetached: (ref: string, label = short(ref)) => void act('checkout', () => gitApi.commitOp(t, { op: 'checkout', ref }), `On ${label}, without a branch.`),
    fetch: (o: { prune?: boolean; all?: boolean } = {}) => void job('fetch', () => gitApi.fetch(t, o)),
    pull: (mode?: GitPullMode) => void job('pull', () => gitApi.pull(t, mode)),
    push: () => void job('push', () => gitApi.push(t, !h.st?.upstream)),
    pushTag: (name: string) => void job('push', () => gitApi.pushTag(t, name)),
    stashAct: (action: 'apply' | 'pop', s: GitStashRef) => void act('stash', () => gitApi.stashAct(t, action, s.ref), action === 'pop' ? 'Stash applied and dropped.' : 'Stash applied.'),
    cherryPick: (c: GitCommit) => void act('commit-op', () => gitApi.commitOp(t, { op: 'cherry-pick', ref: c.hash }), `Cherry-picked ${c.short}.`),
    revert: (c: GitCommit) => void act('commit-op', () => gitApi.commitOp(t, { op: 'revert', ref: c.hash }), `Reverted ${c.short}.`),
    reset: (c: GitCommit, mode: 'soft' | 'mixed') =>
      void act('commit-op', () => gitApi.commitOp(t, { op: 'reset', ref: c.hash, mode }), mode === 'soft' ? 'Reset, the changes are staged.' : 'Reset, the changes are in the files.'),
    operation: (action: 'abort' | 'continue' | 'skip') => void act(action, () => gitApi.operation(t, action), action === 'abort' ? 'Stopped, back to where it was.' : undefined),
    open: setAsk,
  };

  const copy = (text: string): MenuEntry => ({ label: 'Copy Name', icon: 'copy', onSelect: () => void copyAndTell(text) });
  const isCurrent = (name: string) => name === current;

  const branchMenu = (b: GitRefBranch): MenuEntry[] => {
    const remote = b.upstream && !b.gone ? b.upstream : '';
    const onRemote = remote ? remotes.find((r) => remote.startsWith(`${r}/`)) : undefined;
    return [
      { type: 'heading', label: b.name },
      { label: 'Checkout', icon: 'check', disabled: b.current, meta: 'Double-click', onSelect: () => a.checkout(b.name) },
      { label: `Merge Into ${current || 'HEAD'}…`, icon: 'branch', disabled: b.current, onSelect: () => setAsk({ kind: 'merge', from: b.name }) },
      { label: `Rebase ${current || 'HEAD'} Onto This…`, icon: 'branch', disabled: b.current || !current, onSelect: () => setAsk({ kind: 'rebase', onto: b.name }) },
      'sep',
      { label: 'Push', icon: 'arrowUp', disabled: !b.current || !remotes.length, title: b.current ? undefined : 'Check it out to push it', onSelect: () => a.push() },
      { label: 'Set Upstream…', icon: 'cloud', disabled: !remotes.length, onSelect: () => setAsk({ kind: 'upstream', branch: b }) },
      'sep',
      { label: 'Rename…', icon: 'pencil', onSelect: () => setAsk({ kind: 'rename', name: b.name }) },
      copy(b.name),
      { label: 'Delete…', icon: 'trash', danger: true, disabled: b.current, onSelect: () => setAsk({ kind: 'delete', name: b.name }) },
      ...(onRemote ? [{ label: `Delete ${remote}…`, icon: 'trash' as const, danger: true, onSelect: () => setAsk({ kind: 'deleteRemote', remote: onRemote, name: remote.slice(onRemote.length + 1) }) }] : []),
    ];
  };

  const remoteBranchMenu = (remote: string, name: string, ref: string): MenuEntry[] => [
    { type: 'heading', label: ref },
    { label: 'Checkout as Tracking Branch', icon: 'check', disabled: (h.refs?.branches ?? []).some((b) => b.name === name), onSelect: () => a.checkoutTracking(ref) },
    { label: `Merge Into ${current || 'HEAD'}…`, icon: 'branch', onSelect: () => setAsk({ kind: 'merge', from: ref }) },
    { label: `Rebase ${current || 'HEAD'} Onto This…`, icon: 'branch', disabled: !current, onSelect: () => setAsk({ kind: 'rebase', onto: ref }) },
    'sep',
    copy(ref),
    { label: 'Delete on Remote…', icon: 'trash', danger: true, onSelect: () => setAsk({ kind: 'deleteRemote', remote, name }) },
  ];

  const tagMenu = (tag: GitTagRef): MenuEntry[] => [
    { type: 'heading', label: tag.name },
    { label: 'Checkout', icon: 'check', onSelect: () => a.checkoutDetached(tag.name, tag.name) },
    { label: 'Push', icon: 'arrowUp', disabled: !remotes.length, onSelect: () => a.pushTag(tag.name) },
    copy(tag.name),
    { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setAsk({ kind: 'deleteTag', name: tag.name }) },
  ];

  const stashMenu = (s: GitStashRef): MenuEntry[] => [
    { type: 'heading', label: s.message || s.ref },
    { label: 'Apply', icon: 'download', onSelect: () => a.stashAct('apply', s) },
    { label: 'Pop', icon: 'download', title: 'Apply it, then drop it', onSelect: () => a.stashAct('pop', s) },
    { label: 'Drop…', icon: 'trash', danger: true, onSelect: () => setAsk({ kind: 'drop', stash: s }) },
  ];

  const commitMenu = (c: GitCommit): MenuEntry[] => [
    { type: 'heading', label: `${c.short} · ${c.subject}` },
    { label: 'Checkout (Detached HEAD)', icon: 'branch', onSelect: () => a.checkoutDetached(c.hash, c.short) },
    { label: 'Create Branch Here…', icon: 'plus', onSelect: () => setAsk({ kind: 'branch', at: c }) },
    { label: 'Create Tag Here…', icon: 'tag', onSelect: () => setAsk({ kind: 'tag', at: c }) },
    'sep',
    { label: `Cherry-pick Onto ${current || 'HEAD'}`, onSelect: () => a.cherryPick(c) },
    { label: 'Revert Commit', icon: 'undo', onSelect: () => a.revert(c) },
    { label: `Merge Into ${current || 'HEAD'}…`, icon: 'branch', onSelect: () => setAsk({ kind: 'merge', from: c.hash }) },
    { label: `Rebase ${current || 'HEAD'} Onto Here…`, icon: 'branch', disabled: !current, onSelect: () => setAsk({ kind: 'rebase', onto: c.hash }) },
    { type: 'heading', label: `Reset ${current || 'HEAD'} to here` },
    { label: 'Soft', meta: 'keep staged', indent: 1, onSelect: () => a.reset(c, 'soft') },
    { label: 'Mixed', meta: 'keep in files', indent: 1, onSelect: () => a.reset(c, 'mixed') },
    { label: 'Hard…', meta: 'discard', icon: 'alertCircle', danger: true, indent: 1, onSelect: () => setAsk({ kind: 'hard', commit: c }) },
    'sep',
    { label: 'Compare With Working Tree', onSelect: () => h.compare(c, true) },
    { label: `Compare With ${current || 'HEAD'}`, onSelect: () => h.compare(c, false) },
    'sep',
    { label: 'Copy SHA', icon: 'copy', onSelect: () => void copyAndTell(c.hash) },
    { label: 'Copy Message', icon: 'copy', onSelect: () => void copyAndTell(c.subject) },
  ];

  const branchOptions = otherBranches(h.refs);
  const remoteRefs = (h.refs?.remotes ?? []).flatMap((r) => (r.branches ?? []).filter((b) => b.name !== 'HEAD').map((b) => b.ref));
  const close = () => setAsk(null);

  const overlay = !ask ? null : ask.kind === 'branch' ? (
    <NameDialog
      title={ask.at ? `New branch at ${ask.at.short}` : `New branch from ${current || 'HEAD'}`}
      label="Branch name"
      cta="Create branch"
      check={{ label: 'Check it out', initial: true }}
      onClose={close}
      onSave={(name, sw) => inDialog(() => gitApi.createBranch(t, name, sw, ask.at?.hash)).then(said(sw ? `On ${name}.` : `Branch ${name} made.`))}
    />
  ) : ask.kind === 'tag' ? (
    <NameDialog title={`New tag at ${ask.at.short}`} label="Tag name" cta="Create tag" onClose={close} onSave={(name) => inDialog(() => gitApi.tag(t, { name, ref: ask.at.hash })).then(said(`Tag ${name} made.`))} />
  ) : ask.kind === 'rename' ? (
    <NameDialog title={`Rename ${ask.name}`} label="New name" cta="Rename" initial={ask.name} onClose={close} onSave={(to) => inDialog(() => gitApi.renameBranch(t, ask.name, to))} />
  ) : ask.kind === 'upstream' ? (
    <UpstreamDialog branch={ask.branch.name} current={ask.branch.upstream ?? ''} options={remoteRefs} onClose={close} onSave={(u) => inDialog(() => gitApi.setUpstream(t, ask.branch.name, u))} />
  ) : ask.kind === 'delete' ? (
    <DeleteBranchDialog
      name={ask.name}
      onClose={close}
      onDelete={(force) => inDialog(() => (force ? gitApi.forceDeleteBranch(t, ask.name) : gitApi.deleteBranch(t, ask.name))).then(said(`Deleted ${ask.name}.`))}
    />
  ) : ask.kind === 'deleteRemote' ? (
    <ConfirmDialog title={`Delete ${ask.remote}/${ask.name}?`} confirmLabel="Delete on remote" danger icon="trash" onClose={close} onConfirm={() => job('push', () => gitApi.deleteRemoteBranch(t, ask.remote, ask.name))}>
      <p>
        The branch goes from {ask.remote} for everyone who uses it. Local branches stay.
      </p>
    </ConfirmDialog>
  ) : ask.kind === 'deleteTag' ? (
    <ConfirmDialog title={`Delete tag ${ask.name}?`} confirmLabel="Delete tag" danger icon="trash" onClose={close} onConfirm={() => inDialog(() => gitApi.deleteTag(t, ask.name)).then(said(`Deleted ${ask.name}.`))}>
      <p>The tag goes from this repository. A copy already pushed stays on the remote.</p>
    </ConfirmDialog>
  ) : ask.kind === 'drop' ? (
    <ConfirmDialog title="Drop this stash?" confirmLabel="Drop" danger icon="trash" onClose={close} onConfirm={() => inDialog(() => gitApi.stashAct(t, 'drop', ask.stash.ref)).then(said('Stash dropped.'))}>
      <p>“{ask.stash.message || ask.stash.ref}” goes for good, with the changes it holds.</p>
    </ConfirmDialog>
  ) : ask.kind === 'hard' ? (
    <ConfirmDialog
      title={`Reset ${current || 'HEAD'} to ${ask.commit.short}?`}
      confirmLabel="Reset hard"
      danger
      icon="alert"
      onClose={close}
      onConfirm={() => inDialog(() => gitApi.commitOp(t, { op: 'reset', ref: ask.commit.hash, mode: 'hard' })).then(said('Reset. What was not committed stays in Local History.'))}
    >
      <p>Commits after it leave the branch, and the files go back to it. Changes that are not committed stay in Local History.</p>
    </ConfirmDialog>
  ) : ask.kind === 'merge' ? (
    <MergeDialog
      from={ask.from}
      into={current}
      options={branchOptions}
      changed={changed}
      onClose={close}
      onMerge={(from, s: MergeStrategy) =>
        inDialog(() => gitApi.commitOp(t, { op: 'merge', ref: from, ...(s === 'noff' ? { noFF: true } : s === 'squash' ? { squash: true } : {}) })).then((st) => {
          if (!st.conflicts) toast.success(s === 'squash' ? 'Merged changes are staged: commit them.' : `Merged ${from.length === 40 ? short(from) : from}.`);
        })
      }
    />
  ) : ask.kind === 'rebase' ? (
    <RebaseDialog
      onto={ask.onto}
      current={current}
      options={branchOptions}
      changed={changed}
      onClose={close}
      onRebase={(onto, autostash) =>
        inDialog(() => gitApi.rebase(t, onto, autostash)).then((st) => {
          if (!st.operation) toast.success(`Rebased onto ${onto.length === 40 ? short(onto) : onto}.`);
        })
      }
    />
  ) : (
    <StashDialog onClose={close} onStash={(m, u) => inDialog(() => gitApi.stashSave(t, m, u)).then(said('Changes stashed.'))} />
  );

  return { a, overlay, branchMenu, remoteBranchMenu, tagMenu, stashMenu, commitMenu, isCurrent };
}

export type GitActions = ReturnType<typeof useGitActions>;
