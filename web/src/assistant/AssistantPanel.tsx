// The voice assistant's panel (docs/API-voice.md §7, mockups/voice-assistant): bottom right on a
// computer, full screen with the big orb on a phone (≤ 640 px). The host also keeps the hub told
// which page is open and owns Ctrl+Space.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { jumpToSession } from '../agents/jump';
import { Button } from '../components/Button';
import { Icon, type IconName } from '../components/Icon';
import { toast } from '../components/Toast';
import { fmt } from '../lib/keys';
import { usePath } from '../lib/router';
import { useMediaQuery } from '../lib/useMediaQuery';
import { useProject, useSettings } from '../store';
import { Orb, Wave, type OrbLook } from './Orb';
import { assistant, contextOf, isAssistantShortcut, useAssistant, type AssistantView } from './store';
import type { TranscriptItem } from './types';
import './assistant.css';

/** Mounted once in the app: the panel while a session is open, and the shortcut. */
export function AssistantHost() {
  const enabled = !!useSettings()?.voice?.assistant;
  const path = usePath();
  const v = useAssistant();

  useEffect(() => {
    assistant.setRoute(path, window.location.search);
  }, [path]);

  // the assistant turned off, or logged out: the session ends
  useEffect(() => {
    if (!enabled && assistant.get().open) void assistant.stop();
  }, [enabled]);
  useEffect(() => () => void assistant.stop(), []);

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isAssistantShortcut(e)) return;
      e.preventDefault();
      e.stopPropagation();
      assistant.toggle();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enabled]);

  if (!v.open) return null;
  return <AssistantPanel v={v} />;
}

const lookOf = (v: AssistantView): OrbLook => (v.nextcode && (v.state === 'thinking' || v.state === 'listening') ? 'nextcode' : v.state);

function yesNo(v: AssistantView) {
  return v.session?.language === 'en' ? '“yes” or “cancel”' : '“ya” or “batal”';
}

/** The state in words: what is happening, and what the owner can do. */
export function statusOf(v: AssistantView): { label: string; hint: string } {
  const nc = v.nextcode;
  switch (v.state) {
    case 'connecting':
      return { label: 'Connecting…', hint: '' };
    case 'listening':
      return { label: v.muted ? 'Microphone off' : 'Listening', hint: nc ? `talk to NextCode “${nc.title}”` : v.muted ? 'type a message' : '' };
    case 'thinking':
      return { label: nc ? 'Waiting for NextCode' : 'Thinking…', hint: '' };
    case 'speaking':
      return { label: 'Speaking', hint: 'talk to interrupt' };
    case 'confirm':
      return { label: 'Needs confirmation', hint: `say ${yesNo(v)}` };
    case 'error':
      return { label: 'Something went wrong', hint: '' };
    default:
      return { label: 'Ready', hint: '' };
  }
}

function useScope(v: AssistantView): string {
  const path = usePath();
  const project = useProject(contextOf(path).projectId);
  if (v.nextcode) return `NextCode · ${v.nextcode.title}`;
  return project ? `All projects · ${project.name} open` : 'All projects';
}

function openChat(sessionId: string) {
  if (!jumpToSession(sessionId)) toast.error('That chat is not on a board that can be opened.');
}

function AssistantPanel({ v }: { v: AssistantView }) {
  const phone = useMediaQuery('(max-width: 640px)');
  const [typing, setTyping] = useState(false);
  const scope = useScope(v);
  return (
    <div className={`asst-panel ${phone ? 'is-phone' : 'glass-2'}`} role="dialog" aria-label="Assistant" data-state={v.state}>
      {phone ? <PhoneBody v={v} scope={scope} typing={typing} setTyping={setTyping} /> : <DesktopBody v={v} scope={scope} typing={typing} setTyping={setTyping} />}
    </div>
  );
}

interface BodyProps {
  v: AssistantView;
  scope: string;
  typing: boolean;
  setTyping: (t: boolean) => void;
}

function ScopeChip({ v, scope }: { v: AssistantView; scope: string }) {
  return (
    <span className={`asst-scope ${v.nextcode ? 'is-nextcode' : ''}`}>
      {v.nextcode ? <span className="asst-scope-dot" aria-hidden="true" /> : <Icon name="globe" />}
      <span className="truncate">{scope}</span>
    </span>
  );
}

function DesktopBody({ v, scope, typing, setTyping }: BodyProps) {
  const st = statusOf(v);
  return (
    <>
      <header className="asst-head">
        <span className="asst-title">Assistant</span>
        <span className="badge asst-tag">experimental</span>
        <ScopeChip v={v} scope={scope} />
        <span className="spacer" />
        <Button size="sm" variant="ghost" iconOnly icon="keyboard" aria-label="Type a message" title="Type a message" aria-pressed={typing} onClick={() => setTyping(!typing)} />
        <Button size="sm" variant="ghost" iconOnly icon="close" aria-label="End the assistant" title={`End · ${fmt('Ctrl+Space')}`} onClick={() => void assistant.stop()} />
      </header>
      {v.nextcode && <NextCodeBar v={v} />}
      <Transcript v={v} />
      {v.state === 'error' && <ErrorBox v={v} />}
      {typing && <TypeBox autoFocus onDone={() => undefined} />}
      <footer className="asst-foot">
        <Orb look={lookOf(v)} size="sm" />
        <div className="asst-status" aria-live="polite">
          <span>
            <strong>{st.label}</strong>
            {st.hint && <span className="asst-hint"> · {st.hint}</span>}
          </span>
          {(v.state === 'listening' || v.state === 'speaking') && !v.muted && <Wave />}
        </div>
        {v.state === 'speaking' && <Button size="sm" variant="ghost" iconOnly icon="stop" aria-label="Stop speaking" title="Stop speaking" onClick={() => assistant.interrupt()} />}
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon={v.muted ? 'micOff' : 'mic'}
          aria-label={v.muted ? 'Turn the microphone on' : 'Turn the microphone off'}
          title={v.muted ? 'Microphone off' : 'Microphone on'}
          aria-pressed={v.muted}
          className={v.muted ? 'asst-muted' : ''}
          disabled={!v.session}
          onClick={() => assistant.setMuted(!v.muted)}
        />
        <Button size="sm" variant="danger" onClick={() => void assistant.stop()}>
          End
        </Button>
      </footer>
    </>
  );
}

function NextCodeBar({ v }: { v: AssistantView }) {
  const nc = v.nextcode!;
  return (
    <div className="asst-nextcode">
      <span className="asst-scope-dot" aria-hidden="true" />
      <span className="truncate">
        Talking to NextCode <strong>“{nc.title}”</strong>
      </span>
      <span className="spacer" />
      <Button size="sm" variant="ghost" icon="external" onClick={() => openChat(nc.sessionId)}>
        Open chat
      </Button>
      <Button size="sm" variant="secondary" icon="undo" onClick={() => assistant.leaveNextcode()}>
        Back to assistant
      </Button>
    </div>
  );
}

function Transcript({ v }: { v: AssistantView }) {
  const ref = useRef<HTMLDivElement>(null);
  const last = v.items[v.items.length - 1];
  const lastText = last && 'text' in last ? last.text : '';
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [v.items.length, lastText]);
  return (
    <div ref={ref} className="asst-log" role="log" aria-label="Conversation">
      {v.items.length === 0 && v.state !== 'error' && (
        <p className="asst-empty">{v.state === 'connecting' ? 'Opening the microphone…' : 'Say what you need: who needs me, tell an agent something, open a board.'}</p>
      )}
      {v.items.map((i) => (
        <Item key={i.id} i={i} v={v} />
      ))}
    </div>
  );
}

const TOOL_ICON: Record<string, IconName> = {
  overview: 'grid',
  needs_me: 'bell',
  agent_reply: 'message',
  search_memory: 'brain',
  send_to_agent: 'send',
  tell_lead: 'users',
  answer_agent: 'check',
  stop_agent: 'stop',
  open: 'external',
  talk_to_nextcode: 'message',
  confirm: 'shield',
};

function Item({ i, v }: { i: TranscriptItem; v: AssistantView }) {
  switch (i.kind) {
    case 'user':
      return <p className={`asst-user ${i.final ? '' : 'is-partial'}`}>{i.text}</p>;
    case 'assistant':
      return <p className={`asst-reply ${i.final ? '' : 'is-partial'}`}>{i.text}</p>;
    case 'notice':
      return <p className="asst-notice">{i.text}</p>;
    case 'tool':
      return (
        <div className="asst-card">
          <span className="asst-card-icon">
            <Icon name={TOOL_ICON[i.name] ?? 'bolt'} />
          </span>
          <span className="asst-card-text">
            <strong>{i.label}</strong>
            {i.detail && <span className="asst-card-sub">{i.detail}</span>}
          </span>
          <span className={`asst-card-state ${i.ok === undefined ? '' : i.ok ? 'is-ok' : 'is-failed'}`}>
            {i.ok === undefined ? (
              <>
                <span className="spinner" aria-hidden="true" /> running
              </>
            ) : i.ok ? (
              'done'
            ) : (
              'failed'
            )}
          </span>
        </div>
      );
    case 'confirm':
      return <ConfirmCard i={i} v={v} />;
  }
}

function ConfirmCard({ i, v }: { i: Extract<TranscriptItem, { kind: 'confirm' }>; v: AssistantView }) {
  return (
    <div className="asst-card asst-confirm">
      <span className="asst-card-icon">
        <Icon name="shield" />
      </span>
      <span className="asst-card-text">
        <strong>{i.question}</strong>
        {!i.done && <span className="asst-card-sub">Needs confirmation · say {yesNo(v)}</span>}
      </span>
      {i.done ? (
        <span className={`asst-card-state ${i.done === 'yes' ? 'is-ok' : ''}`}>{i.done === 'yes' ? 'confirmed' : 'cancelled'}</span>
      ) : (
        <span className="asst-confirm-btns">
          <Button size="sm" variant="secondary" onClick={() => assistant.confirm(i.confirmId, false)}>
            Cancel
          </Button>
          <Button size="sm" variant="primary" onClick={() => assistant.confirm(i.confirmId, true)}>
            Yes
          </Button>
        </span>
      )}
    </div>
  );
}

function ErrorBox({ v }: { v: AssistantView }) {
  return (
    <div className="asst-error" role="alert">
      <Icon name="alertCircle" />
      <span className="asst-error-text">{v.error || 'The assistant stopped.'}</span>
      <Button size="sm" variant="secondary" icon="refresh" onClick={() => void assistant.start()}>
        Retry
      </Button>
    </div>
  );
}

function TypeBox({ autoFocus, onDone }: { autoFocus?: boolean; onDone: () => void }) {
  const [text, setText] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    assistant.sendText(text);
    setText('');
    onDone();
  };
  return (
    <form className="asst-type" onSubmit={submit}>
      <input className="control control-sm" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type a message…" aria-label="Message to the assistant" autoFocus={autoFocus} />
      <Button size="sm" variant="primary" iconOnly icon="send" type="submit" aria-label="Send" disabled={!text.trim()} />
    </form>
  );
}

// ---- phone: the big orb

/** What the phone shows under the orb: a waiting confirmation, else the newest line. */
function caption(v: AssistantView): TranscriptItem | undefined {
  for (let k = v.items.length - 1; k >= 0; k--) {
    const i = v.items[k];
    if (i.kind === 'confirm' && !i.done) return i;
    if (i.kind === 'user' || i.kind === 'assistant') return i;
  }
  return undefined;
}

function PhoneBody({ v, scope, typing, setTyping }: BodyProps) {
  const st = statusOf(v);
  const c = caption(v);
  return (
    <>
      <div className="asst-phone-top">
        <ScopeChip v={v} scope={scope} />
      </div>
      <div className="asst-phone-stage">
        <Orb look={lookOf(v)} size="lg" />
        <div className="asst-phone-caption">
          {c?.kind === 'confirm' ? (
            <ConfirmCard i={c} v={v} />
          ) : c?.kind === 'user' ? (
            <p className="asst-phone-user">“{c.text}”</p>
          ) : c?.kind === 'assistant' ? (
            <p className="asst-phone-reply">{c.text}</p>
          ) : null}
        </div>
        {v.state === 'error' ? (
          <ErrorBox v={v} />
        ) : (
          <p className="asst-phone-status" aria-live="polite">
            {st.label}
            {st.hint && ` · ${st.hint}`}
          </p>
        )}
        {typing && <TypeBox autoFocus onDone={() => setTyping(false)} />}
      </div>
      <div className="asst-phone-controls">
        {v.nextcode ? (
          <button type="button" className="asst-round" aria-label="Back to the assistant" title="Back to the assistant" onClick={() => assistant.leaveNextcode()}>
            <Icon name="undo" />
          </button>
        ) : (
          <button type="button" className={`asst-round ${v.muted ? 'asst-muted' : ''}`} aria-label={v.muted ? 'Turn the microphone on' : 'Turn the microphone off'} aria-pressed={v.muted} disabled={!v.session} onClick={() => assistant.setMuted(!v.muted)}>
            <Icon name={v.muted ? 'micOff' : 'mic'} />
          </button>
        )}
        {v.state === 'speaking' && (
          <button type="button" className="asst-round" aria-label="Stop speaking" onClick={() => assistant.interrupt()}>
            <Icon name="stop" />
          </button>
        )}
        <button type="button" className="asst-round" aria-label="Type a message" aria-pressed={typing} onClick={() => setTyping(!typing)}>
          <Icon name="keyboard" />
        </button>
        <button type="button" className="asst-round asst-end" aria-label="End the assistant" onClick={() => void assistant.stop()}>
          <Icon name="close" />
        </button>
      </div>
    </>
  );
}
