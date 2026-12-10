// Terminal node header (DESIGN.md §3.5, docs/API-agents.md §2/§17): state dot, handle
// (double-click to rename), title "@ machine", YOLO / profile badges, "Output", the
// agent-state pill (+ activity), remote badge and the actions menu.
// useConsoleActions() holds the agent actions and their dialogs so the header menu and
// the exit bar share them.

import { picksOwnAccount } from '../nextcode/engines';
import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { api, errorMessage, isCode } from '../api';
import { launchAgent, NEXTCODE_SWITCH, restartConsole, resumeMode } from '../agents/actions';
import { modelSummary } from '../agents/models';
import { SwitchAgentDialog } from '../agents/AgentPicker';
import { agentById, canContinue, canPickInCli, canResumeExact, hasTranscript, hasYolo, isChatAgent, useAgent } from '../agents/catalog';
import { OutputViewer } from '../agents/OutputViewer';
import { ResumePicker } from '../agents/ResumePicker';
import { agentPill, handleOf, handleProblem, hasOutput, isAgentConsole, profileChip, type Pill } from '../agents/state';
import { stepScale } from '../agents/textSize';
import { onMachine, YoloConfirm } from '../agents/YoloConfirm';
import { Button } from '../components/Button';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { Menu, type MenuEntry } from '../components/Menu';
import { toast } from '../components/Toast';
import { fmt } from '../lib/keys';
import type { SocketState } from '../lib/socket';
import type { Agent, Conversation, LaunchMode, Machine, Session } from '../lib/types';
import { projectParts } from '../lib/parts';
import { renameTo, useRenameDraft } from '../lib/renameDraft';
import { machineNameOf, store, useProfile, useProject, useSettings } from '../store';
import { splitAccount } from '../providers/AccountOptions';
import { ProviderBadge } from '../providers/ProviderBadge';
import { placeOfSession, rectOf } from './controller';
import { DisplayButton } from './DisplayButton';
import { FocusButton } from './FocusButton';
import { CopyText } from './KeyBar';
import { liveConsole } from './consoleKeys';
import { placeNear } from './layout';
import { machineStatus } from './sessionStatus';
import { useBoardEnv } from './ui';
import { QueueBadge } from '../orch/DeliveryQueue';
import { isAgentSession, orchError, pauseSessions, resumeSessions } from '../orch/actions';
import { orchApi } from '../orch/api';
import { orchStore, useOrch } from '../orch/store';
import { groupOf, removeFromGroupOps } from './groups';
import { readGroup } from './kinds';

/** Remote badge tint follows the machine's connection state. */
const REMOTE_BADGE: Record<string, string> = {
  success: 'badge-info',
  busy: 'badge-info',
  warning: 'badge-warning',
  danger: 'badge-danger',
  grey: '',
};

/** CSS class used as React Flow's dragHandle selector. */
export const DRAG_HANDLE_CLASS = 'nb-node-header';

type Dialog =
  | { t: 'close' }
  | { t: 'restart'; mode: Exclude<LaunchMode, 'shell'>; agentSessionId?: string }
  | { t: 'wrap'; mode: Exclude<LaunchMode, 'shell'>; agentSessionId?: string }
  | { t: 'yoloOn' }
  | { t: 'yoloOff' }
  | { t: 'switch'; agent?: string }
  | { t: 'picker' }
  | { t: 'output' }
  | { t: 'copy' };

const who = (s: Session) => (s.handle ? `@${s.handle}` : `“${s.name}”`);

const HANDOFF_OVER = ['done', 'failed', 'manual'];

function switchStep(state: string, to: string): string {
  switch (state) {
    case 'collecting':
    case 'summarizing':
      return `Writing a brief for ${to}…`;
    case 'delivering':
      return `Briefing ${to}…`;
    default:
      return `Starting ${to}…`;
  }
}

/** Agent actions of one console + the dialogs they open. */
// Sleeping agents (ROADMAP #50, API-agents §28).
async function sleep(session: Session) {
  try {
    store.upsertSession(await api.sleepSession(session.id));
  } catch (err) {
    toast.error(`${who(session)} stays awake: ${errorMessage(err).replace(/^the console cannot sleep now: /, '')}.`);
  }
}

async function wake(session: Session) {
  try {
    store.upsertSession(await api.wakeSession(session.id));
  } catch (err) {
    toast.error(`Could not wake ${who(session)}: ${errorMessage(err)}`);
  }
}

export function useConsoleActions(nodeId: string, session: Session, machine: Machine | undefined) {
  const { ctl } = useBoardEnv();
  const agent = useAgent(session.agent || session.preset);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const close = () => setDialog(null);
  const agentRunning = session.status === 'running' && session.agentState !== 'shell' && session.agentState !== undefined;
  const busyTurn = session.agentState === 'working' || session.agentState === 'needsYou';

  /** Start / restart the agent; asks first when that would interrupt a turn. */
  const launch = async (mode: Exclude<LaunchMode, 'shell'>, agentSessionId?: string, confirmed = false) => {
    if (!confirmed && agentRunning && busyTurn) {
      setDialog({ t: 'restart', mode, agentSessionId });
      return;
    }
    const r = await launchAgent(session, mode, agentSessionId);
    if (r === 'wrap_missing') setDialog({ t: 'wrap', mode, agentSessionId });
  };

  const restartAgent = () => void launch('fresh');
  const resume = () => {
    const r = canResumeExact(agent) ? resumeMode(session) : { mode: 'continue' as const };
    void launch(r.mode, r.agentSessionId);
  };
  const pick = () => {
    if (hasTranscript(agent)) setDialog({ t: 'picker' });
    else if (canPickInCli(agent)) void launch('pick');
  };

  const resumeNew = async (c: Conversation) => {
    const n = ctl.node(nodeId);
    const base = n ? rectOf(n) : { x: 0, y: 0, w: 720, h: 440 };
    const rect = placeNear(ctl.nodes.map(rectOf), { x: base.x + base.w * 1.5 + 40, y: base.y + base.h / 2 }, base.w, base.h);
    const s = await ctl.spawn({
      // where this one works: its root or part, and for an agent of a server or read-only part
      // that machine and folder (not the hub's work folder on This PC)
      ...placeOfSession(session),
      preset: session.agent || session.preset,
      name: '',
      rect,
      profileId: session.profileId || undefined,
      providerId: session.providerId || undefined,
      launch: { mode: 'resume', agentSessionId: c.agentSessionId },
    });
    if (!s) throw new Error('The new console could not be started.');
  };

  const resumeHere = async (c: Conversation) => {
    // a running agent switches conversations with one restart (Phase 5 agentSessionId)
    if (session.status === 'running' && session.agentState !== 'shell' && session.foreground !== 'shell') {
      if (!(await restartConsole(session, { mode: 'resume', agentSessionId: c.agentSessionId }, 'Resume'))) throw new Error('The conversation could not be resumed here.');
      return;
    }
    const r = await launchAgent(session, 'resume', c.agentSessionId);
    if (r === 'wrap_missing') setDialog({ t: 'wrap', mode: 'resume', agentSessionId: c.agentSessionId });
    else if (r !== 'ok') throw new Error('The conversation could not be resumed here.');
  };

  const dialogs: ReactNode = (() => {
    if (!dialog) return null;
    switch (dialog.t) {
      case 'close':
        return (
          <ConfirmDialog title="Close this terminal?" confirmLabel="Close terminal" danger onClose={close} onConfirm={() => ctl.deleteNodes([nodeId])}>
            <p>
              <strong>{handleOf(session)}</strong> on {machineNameOf(session)} will be killed and removed from the board. Its scrollback is
              discarded. Undo ({fmt('Mod+Z')}) starts a fresh terminal in its place.
            </p>
          </ConfirmDialog>
        );
      case 'restart':
        return (
          <ConfirmDialog
            title={`Restart ${agent?.name ?? 'the agent'}?`}
            confirmLabel="Restart agent"
            icon="restart"
            onClose={close}
            onConfirm={() => launch(dialog.mode, dialog.agentSessionId, true)}
          >
            <p>
              {who(session)} is {session.agentState === 'needsYou' ? 'waiting for your answer' : 'in the middle of a turn'}. Restarting stops it; the
              console and its scrollback stay.
            </p>
          </ConfirmDialog>
        );
      case 'wrap':
        return (
          <ConfirmDialog
            title="Restart the whole console?"
            confirmLabel="Restart console"
            icon="restart"
            onClose={close}
            onConfirm={async () => {
              if (!(await restartConsole(session, { mode: dialog.mode }))) throw new Error('Restart failed.');
            }}
          >
            <p>
              The agent did not start from the shell in {who(session)} (the shell may have changed its environment). A full restart launches
              the console again in the same folder; the scrollback stays.
            </p>
          </ConfirmDialog>
        );
      case 'yoloOn':
        return (
          <YoloConfirm
            subject={
              <>
                {who(session)} ({agent?.name ?? session.name}) {onMachine(machine, session.machineName)}
              </>
            }
            extra="NextBoard restarts the agent now and resumes this conversation."
            onClose={close}
            onConfirm={async () => {
              if (!(await restartConsole(session, { ...resumeBody(session, agent), yolo: true }, 'Yolo restart'))) throw new Error('Restart failed.');
            }}
          />
        );
      case 'yoloOff':
        return (
          <ConfirmDialog
            title="Turn off Yolo?"
            confirmLabel="Restart with prompts"
            icon="shield"
            onClose={close}
            onConfirm={async () => {
              if (!(await restartConsole(session, { ...resumeBody(session, agent), yolo: false }, 'Restart'))) throw new Error('Restart failed.');
            }}
          >
            <p>{who(session)} restarts and resumes this conversation, asking for permission again before it edits files or runs commands.</p>
          </ConfirmDialog>
        );
      case 'switch':
        return (
          <SwitchAgentDialog
            session={session}
            initial={dialog.agent}
            onClose={close}
            onModel={async (c) => {
              const ok = await restartConsole(session, { ...resumeBody(session, agent), model: c.model ?? '', effort: c.effort ?? '' }, 'Model');
              if (!ok) throw new Error('The console did not restart.');
            }}
            onSwitch={async (agentId, account, { brief, note, fresh, ...opts }) => {
              // the dialog offers none, but the hub would refuse it (409 nextcode_switch)
              if (isChatAgent(agentById(agentId)) !== isChatAgent(agent)) throw new Error(NEXTCODE_SWITCH);
              try {
                const { profileId, providerId } = splitAccount(account);
                orchStore.upsertHandoff(
                  await orchApi.handoff(session.id, { model: opts.model, effort: opts.effort, agent: agentId, profileId: profileId ?? '', providerId, inPlace: true, noBrief: !brief, note: note || undefined, fresh }),
                );
              } catch (err) {
                throw new Error(orchError(err));
              }
            }}
          />
        );
      case 'picker':
        return <ResumePicker session={session} agent={agent} onClose={close} onResumeHere={resumeHere} onResumeNew={resumeNew} />;
      case 'output':
        return <OutputViewer sessionId={session.id} onClose={close} />;
      case 'copy':
        return <CopyText sessionId={session.id} name={handleOf(session)} onClose={close} />;
    }
  })();

  return { agent, dialog, setDialog, restartAgent, resume, pick, dialogs, agentRunning };
}

/** Restart body that keeps the conversation (exact when possible). */
function resumeBody(s: Session, a: Agent | undefined) {
  if (canResumeExact(a) && s.agentSessionId) return { mode: 'resume' as const };
  if (canContinue(a)) return { mode: 'continue' as const };
  return { mode: 'fresh' as const };
}

export function AgentPillView({ pill }: { pill: Pill }) {
  return (
    <span className="node-pill-wrap">
      <span className={`agent-pill tone-${pill.tone}`} title={pill.detail} aria-label={`Status: ${pill.label}${pill.activity ? ` — ${pill.activity}` : ''}`}>
        {pill.tone === 'needs' && <Icon name="bell" />}
        <span className="agent-pill-label">{pill.label}</span>
      </span>
      {pill.activity && (
        <span className="node-activity truncate" title={pill.activity} aria-hidden="true">
          {pill.activity}
        </span>
      )}
    </span>
  );
}

interface NodeHeaderProps {
  /** Board node id (for undo when the terminal is closed). */
  nodeId: string;
  session: Session;
  machine: Machine | undefined;
  socket: SocketState;
  actions: ReturnType<typeof useConsoleActions>;
  /** Per-console text size override (null = global) and the effective scale. */
  textOverride: number | null;
  textScale: number;
  /** Before the agent's pill: a NextCode card's sub-agents at work. */
  extra?: ReactNode;
}

/**
 * The part of a project in several parts the console works in (ROADMAP #49), or "Root" for one at
 * the project root (v0.9.0-beta.2). A console in no part's folder shows none: no first-part guess.
 */
function PartLabel({ session }: { session: Session }) {
  const project = useProject(session.projectId);
  if (!project) return null;
  const parts = projectParts(project);
  if (session.root && parts.length > 1)
    return (
      <span className="node-part" title={`Works at the root of ${project.name}: every part, from This PC`}>
        <Icon name="layers" />
        Root
      </span>
    );
  // one part: only a read-only one is worth a chip (as before)
  const part = parts.length > 1 ? (session.partId ? parts.find((p) => p.id === session.partId) : undefined) : parts[0]?.readOnly ? parts[0] : undefined;
  if (!part) return null;
  return (
    <span className="node-part" title={`Works in ${part.name} of ${project.name}${part.readOnly ? ', read only' : ''}`}>
      {part.readOnly && <Icon name="lock" />}
      {part.name}
    </span>
  );
}

export interface ConsoleMenuOpts {
  startRename: (what: 'handle' | 'name') => void;
  /** Forward results to another console or group: on the board a click on it, in the Code view a list. */
  forward: MenuEntry[];
  /** The tile's text size (the board's; none in a tab). */
  text?: MenuEntry;
}

/**
 * A console's menu: the same on its board tile and in the Code view (Code view = Board view,
 * DESIGN.md §3.19). The dialogs it opens are actions.dialogs, which the caller renders.
 */
export function useConsoleMenu(nodeId: string, session: Session, actions: ReturnType<typeof useConsoleActions>, opts: ConsoleMenuOpts): MenuEntry[] {
  const { ctl, ui } = useBoardEnv();
  const { agent, setDialog } = actions;
  const switching = useOrch((st) => Object.values(st.handoffs).find((h) => h.inPlace && h.sourceSessionId === session.id && !HANDOFF_OVER.includes(h.state)));
  const backToRun = session.pastRuns?.find((r) => r.agent !== session.agent && r.agentSessionId);
  const backToAgent = useAgent(backToRun?.agent);
  // a terminal console never goes back to NextCode, nor a NextCode console to a terminal agent
  const backTo = backToRun && isChatAgent(backToAgent) === isChatAgent(agent) ? backToRun : undefined;
  const exited = session.status === 'exited';
  const agentConsole = isAgentConsole(session) && session.agentState !== undefined;
  const yoloable = hasYolo(agent);
  const atShell = session.agentState === 'shell';
  // a NextCode console has a chat, no terminal (docs/API-agents.md §30): no terminal text, picker,
  // pause, sleep, text size or kill; its CLI rests by itself when idle
  const chat = isChatAgent(agent);
  const items: MenuEntry[] = [
    { label: session.handle ? 'Rename handle' : 'Rename', icon: 'pencil', onSelect: () => opts.startRename('handle') },
  ];
  if (session.handle) items.push({ label: 'Rename title', icon: 'type', onSelect: () => opts.startRename('name') });
  if (hasOutput(session) || session.reply) items.push({ label: 'See output', icon: 'fileText', onSelect: () => setDialog({ t: 'output' }) });
  // a finger cannot select in the terminal itself (tablets, phones): its text in a sheet instead
  if (liveConsole(session.id) && !chat) items.push({ label: 'Copy text…', icon: 'copy', onSelect: () => setDialog({ t: 'copy' }) });
  if (agentConsole) {
    items.push('sep', { type: 'heading', label: agent?.name ?? 'Agent' });
    items.push({ label: atShell ? 'Start agent' : 'Restart agent', icon: 'restart', disabled: exited, onSelect: actions.restartAgent });
    if (canResumeExact(agent) || canContinue(agent))
      items.push({
        label: canResumeExact(agent) && session.agentSessionId ? 'Resume this conversation' : 'Continue last conversation',
        icon: 'resume',
        disabled: exited,
        onSelect: actions.resume,
      });
    if ((hasTranscript(agent) || canPickInCli(agent)) && !chat) items.push({ label: 'Pick conversation…', icon: 'history', disabled: exited, onSelect: actions.pick });
    // NextCode has permission modes instead; one started with the hub's Yolo default can still leave it
    if (yoloable || (session.yolo && isChatAgent(agent)))
      items.push(
        session.yolo
          ? { label: 'Turn off Yolo…', icon: 'shield', disabled: exited, onSelect: () => setDialog({ t: 'yoloOff' }) }
          : { label: 'Run with Yolo…', icon: 'bolt', disabled: exited, onSelect: () => setDialog({ t: 'yoloOn' }) },
      );
  }
  if (!agentConsole && (session.resumeArgs?.length ?? 0) > 0)
    items.push({ label: 'Restart and resume', icon: 'play', disabled: exited, title: `Restart with ${session.resumeArgs?.join(' ')}`, onSelect: () => void restartConsole(session, { resume: true }) });
  // A console whose agent has ended is exactly one you may want to give to another. NextCode stays
  // NextCode and picks its model, of any account, in its chat (One NextCode).
  if (!picksOwnAccount(agent))
    items.push({ label: 'Agent and model…', icon: 'bot', disabled: session.agentState === undefined || !!switching, onSelect: () => setDialog({ t: 'switch' }) });
  if (backTo && !picksOwnAccount(agent)) {
    items.push({ label: `Back to ${backToAgent?.name ?? backTo.agent}…`, icon: 'history', disabled: !!switching, onSelect: () => setDialog({ t: 'switch', agent: backTo.agent }) });
  }
  // Phase 6: pause / resume, hand off, forward, group membership
  if (agentConsole && isAgentSession(session)) {
    items.push('sep', { type: 'heading', label: 'Orchestration' });
    if (!chat)
      items.push(
        session.paused
          ? { label: 'Resume', icon: 'play', onSelect: () => void resumeSessions([session]) }
          : { label: 'Pause', icon: 'pause', disabled: exited || atShell, title: 'Stop the process until you resume it (state is kept)', onSelect: () => void pauseSessions([session]) },
      );
    items.push({ label: 'Hand off…', icon: 'handoff', disabled: exited || atShell, title: 'Continue this task in a new console of another agent', onSelect: () => ui.set({ handoff: session.id }) });
    // ROADMAP #50: an idle agent's process ends to free memory and resumes when needed
    if (session.machineId === 'local' && !chat) {
      items.push(
        session.asleep
          ? { label: 'Wake now', icon: 'sun', title: 'Start it again with its conversation', onSelect: () => void wake(session) }
          : {
              label: 'Sleep now',
              icon: 'moon',
              disabled: session.agentState !== 'ready' || !!session.keepAwake || !!session.paused,
              title: 'End its process to free memory; it resumes its conversation when you type into it or send it work',
              onSelect: () => void sleep(session),
            },
        {
          label: 'Keep awake',
          icon: 'eye',
          checked: !!session.keepAwake,
          title: 'Never put this agent to sleep when it is idle',
          onSelect: () =>
            void api
              .keepAwake(session.id, !session.keepAwake)
              .then((s) => store.upsertSession(s))
              .catch((err) => toast.error(`Could not change ${who(session)}: ${errorMessage(err)}`)),
        },
      );
    }
  }
  items.push(...opts.forward);
  const group = groupOf(ctl.nodes, nodeId);
  if (group) {
    items.push({
      label: `Remove from ${readGroup(group).name}`,
      icon: 'ungroup',
      onSelect: () => ctl.apply(removeFromGroupOps(ctl.nodes, nodeId)),
    });
  }
  if (opts.text && !chat) items.push('sep', opts.text);
  items.push('sep', {
    label: 'Restart console',
    icon: 'restart',
    title: chat ? 'Stop its CLI; the next message starts it again on the same conversation' : 'Kill the console and launch it again (scrollback stays)',
    onSelect: () => void restartConsole(session, agentConsole ? resumeBody(session, agent) : {}),
  });
  if (!chat)
    items.push({
      label: 'Kill process',
      icon: 'power',
      disabled: exited,
      onSelect: () =>
        void api
          .killSession(session.id)
          .then((s) => store.upsertSession(s))
          .catch((err) => toast.error(`Kill failed for ${who(session)}: ${errorMessage(err)}`)),
    });
  items.push('sep', { label: chat ? 'Close console…' : 'Close terminal…', icon: 'trash', danger: true, onSelect: () => setDialog({ t: 'close' }) });
  return items;
}

export function NodeHeader({ nodeId, session, machine, socket, actions, textOverride, textScale, extra }: NodeHeaderProps) {
  const { ctl, ui } = useBoardEnv();
  const profile = useProfile(session.profileId || undefined);
  const settings = useSettings();
  // none for the default login: nearly every console has it
  const chip = profileChip(session, profile, settings ? (settings.agents.profiles ?? {}) : null);
  const linked = useSyncExternalStore(ctl.sync.subscribe, () => {
    const g = groupOf(ctl.nodes, nodeId);
    return g ? readGroup(g).syncInput : false;
  });
  const [renaming, setRenaming] = useState<'handle' | 'name' | null>(null);
  // renamed in another tab while the field is open: it shows that name until typed in
  const draft = useRenameDraft(renaming === 'handle' ? (session.handle ?? '') : session.name);
  const [draftError, setDraftError] = useState('');
  // Guards against Enter + blur both committing the same rename.
  const renamingRef = useRef(false);

  const { agent, setDialog } = actions;
  const switching = useOrch((st) => Object.values(st.handoffs).find((h) => h.inPlace && h.sourceSessionId === session.id && !HANDOFF_OVER.includes(h.state)));
  const switchingTo = useAgent(switching?.agent ?? '');
  const statePill = agentPill(session, socket);
  // While it changes hands the tile says so: the agent's own state is not the story.
  const pill: Pill = switching
    ? { ...statePill, state: 'working', label: 'Switching', dot: 'busy', tone: 'info', activity: switchStep(switching.state, switchingTo?.name ?? switching.agent) }
    : statePill;
  const isRemote = machine?.kind === 'ssh';

  const startRename = (what: 'handle' | 'name') => {
    if (what === 'handle' && !session.handle) what = 'name';
    draft.reset();
    setDraftError('');
    renamingRef.current = true;
    setRenaming(what);
  };

  const commitRename = () => {
    if (!renamingRef.current || !renaming) return;
    const what = renaming;
    // null: not typed in (a rename elsewhere stays), empty, or the name it has
    const value = renameTo(draft.typed(), what === 'handle' ? (session.handle ?? '') : session.name);
    if (what === 'handle' && value) {
      const problem = handleProblem(value);
      if (problem) {
        setDraftError(problem);
        return;
      }
    }
    renamingRef.current = false;
    setRenaming(null);
    draft.reset();
    if (!value) return;
    if (what === 'handle') {
      api
        .setHandle(session.id, value)
        .then((s) => store.upsertSession(s))
        .catch((err) =>
          toast.error(isCode(err, 'handle_taken') ? `@${value} is already used by another console. Pick another name.` : `Could not rename ${who(session)}: ${errorMessage(err)}`),
        );
    } else {
      api
        .renameSession(session.id, value)
        .then((s) => store.upsertSession(s))
        .catch((err) => toast.error(`Rename failed for ${who(session)}: ${errorMessage(err)}`));
    }
  };

  const onRenameKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commitRename();
    else if (e.key === 'Escape') {
      e.stopPropagation();
      renamingRef.current = false;
      draft.reset();
      setRenaming(null);
    }
  };

  const setText = (v: number | null) => ctl.updateData(nodeId, { textScale: v });
  const dec = stepScale(textScale, -1);
  const inc = stepScale(textScale, 1);
  const items = useConsoleMenu(nodeId, session, actions, {
    startRename,
    forward: [{ label: 'Forward results to…', icon: 'forward', title: 'Then click the console or group that should receive them', onSelect: () => ui.set({ connectFrom: nodeId }) }],
    text: {
      type: 'stepper',
      label: 'Text',
      value: textOverride === null ? `${textScale}%` : `${textScale}%*`,
      decLabel: 'Smaller text',
      incLabel: 'Larger text',
      resetLabel: 'Global',
      onDec: dec ? () => setText(dec) : undefined,
      onInc: inc ? () => setText(inc) : undefined,
      onReset: textOverride !== null ? () => setText(null) : undefined,
    },
  });


  const mstatus = machine ? machineStatus(machine) : null;
  const showHandle = !!session.handle;

  return (
    <div className={DRAG_HANDLE_CLASS} title={session.cwd ? `${handleOf(session)} — ${session.remoteCwd || session.cwd}` : handleOf(session)}>
      <span className="tile-mark" aria-hidden="true">
        <span className={`dot dot-${pill.dot}`} />
      </span>

      {renaming ? (
        <span className="node-rename-wrap nodrag">
          <input
            className="control control-sm node-rename"
            value={draft.value}
            autoFocus
            aria-label={renaming === 'handle' ? 'Console handle' : 'Terminal title'}
            aria-invalid={draftError ? true : undefined}
            title={draftError || undefined}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              draft.set(e.target.value);
              setDraftError('');
            }}
            onKeyDown={onRenameKey}
            onBlur={() => {
              if (draftError) {
                renamingRef.current = false;
                draft.reset();
                setRenaming(null);
                toast.error(draftError);
                return;
              }
              commitRename();
            }}
            maxLength={renaming === 'handle' ? 20 : 80}
          />
          {draftError && (
            <span className="node-rename-error" role="alert">
              {draftError}
            </span>
          )}
        </span>
      ) : (
        <span className="node-title">
          <span
            className={showHandle ? 'node-handle' : 'node-name'}
            onDoubleClick={(e) => {
              e.stopPropagation();
              startRename('handle');
            }}
          >
            {showHandle ? `@${session.handle}` : session.name}
          </span>
          {showHandle && (
            <span
              className="node-name-sub"
              onDoubleClick={(e) => {
                e.stopPropagation();
                startRename('name');
              }}
            >
              · {session.name}
            </span>
          )}
          {modelSummary(session.model, session.effort) && (
            <span className="node-model truncate" title={picksOwnAccount(agent) ? 'Model and effort of this chat. Change them in its model menu.' : `Model and effort of this console. They stay when it restarts. Change them under Agent and model…`}>
              {modelSummary(session.model, session.effort)}
            </span>
          )}
          <span
            className="node-at"
            title={
              session.remoteMachineId === 'local'
                ? 'This part is read only: the agent reads it through the hub and changes nothing'
                : session.remoteMachineId
                  ? 'The agent runs on This PC and works on this server'
                  : undefined
            }
          >
            @ {machine?.name ?? session.machineName}
          </span>
          <PartLabel session={session} />
        </span>
      )}

      {session.yolo && (
        <span className="badge badge-warning node-badge" title="Yolo: this agent runs without permission prompts">
          <Icon name="bolt" />
          YOLO
        </span>
      )}
      {chip !== null && (
        <span className="badge badge-info node-badge node-profile" title={`Login profile: ${profile?.name ?? session.profileId}`} aria-label={`Login profile ${profile?.name ?? ''}`}>
          <Icon name="user" />
          <span className="truncate">{chip}</span>
        </span>
      )}
      {session.providerId && <ProviderBadge sessionId={session.id} providerId={session.providerId} />}

      {linked && (
        <span className="node-linked" title="Input linked: what you type here also goes to the rest of the group">
          <Icon name="link" />
          <span className="sr-only">Input linked</span>
        </span>
      )}
      <span className="spacer" />

      {hasOutput(session) && (
        <Button size="sm" variant="ghost" icon="fileText" className="nodrag node-output" onClick={() => setDialog({ t: 'output' })} aria-label={`See output of ${handleOf(session)}`} title="See the last reply">
          <span className="node-output-label">Output</span>
        </Button>
      )}

      <QueueBadge session={session} />

      {extra}
      <AgentPillView pill={pill} />

      {isRemote && (
        <span className={`badge ${REMOTE_BADGE[mstatus?.color ?? 'success']} node-remote`} title={machine ? `${machine.name}: ${mstatus?.label}` : undefined}>
          {session.tmuxName ? 'ssh · tmux' : 'ssh'}
        </span>
      )}

      <FocusButton id={nodeId} />
      <DisplayButton id={nodeId} />
      <Menu className="nodrag" label={`Actions for ${handleOf(session)}`} items={items} />
    </div>
  );
}
