// Settings › Voice › Voice assistant, experimental (docs/API-voice.md §2, §3.1, §3.6; mockups/voice-assistant §4):
// on/off, the engine and what it hears, thinks and speaks with, the OpenAI provider, voices and
// language, idle close, what it may do without asking, the local engines and this month's cost.

import { useEffect, useId, useState, type ReactNode } from 'react';
import { errorMessage, isStatus } from '../api';
import { patchSettings } from '../agents/settings';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { SettingRow, SwitchRow } from '../components/Switch';
import { toast } from '../components/Toast';
import { fmt } from '../lib/keys';
import type { HubEvent } from '../lib/types';
import { money, useProviders } from '../providers/providers';
import { store, useSettings } from '../store';
import { voiceApi } from './api';
import { voiceSettingsOf } from './store';
import type { LocalEngine, VoiceSettings, VoiceStatus } from './types';

const ENGINES: { id: VoiceSettings['engine']; name: string; note: string }[] = [
  { id: 'pipeline', name: 'Free — your NextCode account', note: 'Hears and speaks with the engines below and thinks with a NextCode chat on your NextCode account. Free with the browser, Whisper and Piper.' },
  { id: 'realtime', name: 'OpenAI Realtime', note: 'Speech to speech, the most fluent. Paid per token on the OpenAI provider (mini: $10 per 1M audio tokens in, $20 out).' },
  { id: 'live', name: 'GPT-Live', note: 'OpenAI’s live voice, thinking with your NextCode chat. Paid per minute on the OpenAI provider ($0.05 an active minute).' },
];

const LISTEN: [VoiceSettings['listen'], string][] = [
  ['browser', 'This browser (audio goes to Google or Microsoft)'],
  ['openai', 'OpenAI transcription (paid)'],
  ['whisper', 'Whisper on the hub (free, install below)'],
];
const SPEAK: [VoiceSettings['speak'], string][] = [
  ['browser', 'This browser'],
  ['piper', 'Piper on the hub (free, install below)'],
  ['openai', 'OpenAI speech (paid)'],
];
const REALTIME_MODELS = ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1', 'gpt-realtime-2', 'gpt-realtime-mini', 'gpt-realtime'];
const LIVE_MODELS = ['gpt-live-1.1', 'gpt-live-1'];
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];
const PIPER_VOICES: [string, string][] = [
  ['id_ID-news_tts-medium', 'Indonesian (news_tts, medium)'],
  ['en_US-lessac-medium', 'English (US, lessac, medium)'],
];
const BRAIN_MODELS = ['haiku', 'sonnet', 'opus'];

const LOCAL: { id: 'piper' | 'whisper'; name: string; does: string }[] = [
  { id: 'piper', name: 'Piper', does: 'Speaks, on the hub' },
  { id: 'whisper', name: 'Whisper', does: 'Hears, on the hub (built with cmake and a C++ compiler)' },
];

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type VoiceLocalEvent = { type: 'voiceLocal'; engine: 'piper' | 'whisper' } & LocalEngine;

export function AssistantSettings() {
  const raw = useSettings();
  const v = voiceSettingsOf(raw?.voice);
  const providers = useProviders().filter((p) => p.kind === 'openai');
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState<string>('');

  const reload = () =>
    voiceApi
      .status()
      .then(setStatus)
      .catch((err) => isStatus(err, 404) && setUnsupported(true));

  useEffect(() => {
    void reload();
    return store.onEvent((ev: HubEvent) => {
      const e = ev as unknown as VoiceLocalEvent | { type: string };
      if (e.type !== 'voiceLocal') return;
      const l = e as VoiceLocalEvent;
      setStatus((s) => (s ? { ...s, local: { ...s.local, [l.engine]: { ...s.local[l.engine], state: l.state, progress: l.progress, error: l.error } } } : s));
      if (l.state !== 'installing') void reload();
    });
  }, []);

  if (unsupported || !raw) return null;

  const patch = async (p: Partial<VoiceSettings>) => {
    try {
      await patchSettings({ voice: p });
      void reload();
    } catch (err) {
      toast.error(`Could not save: ${errorMessage(err)}`);
    }
  };

  const local = async (engine: 'piper' | 'whisper', install: boolean) => {
    setBusy(engine);
    try {
      if (install) {
        await voiceApi.install(engine);
        setStatus((s) => (s ? { ...s, local: { ...s.local, [engine]: { ...s.local[engine], state: 'installing', progress: 0, error: undefined } } } : s));
      } else {
        await voiceApi.uninstall(engine);
        void reload();
      }
    } catch (err) {
      toast.error(`${install ? 'Could not install' : 'Could not remove'} ${cap(engine)}: ${errorMessage(err)}`);
    } finally {
      setBusy('');
    }
  };

  const usesOpenAIVoice = v.engine !== 'pipeline' || v.speak === 'openai';

  return (
    <>
      <section className="card settings-card" aria-labelledby="va-main">
        <div className="asst-settings-head">
          <span className="asst-settings-orb" aria-hidden="true" />
          <h3 id="va-main" className="section-title">
            Voice assistant
          </h3>
          <span className="badge badge-warning">Experimental</span>
        </div>
        <SwitchRow
          title="Use the assistant"
          hint={`Experimental: it may change, and not every engine has been tried yet. A spoken assistant for all of NextBoard: who needs you, tell an agent, ask the lead, open a board, or talk to a NextCode chat. The Assistant button in the header, or ${fmt('Ctrl+Space')}.`}
          checked={v.assistant}
          onChange={(on) => void patch({ assistant: on })}
        />
        {v.assistant && (
          <>
            {!!status?.missing?.length && (
              <p className="asst-missing" role="status">
                <Icon name="alertCircle" />
                <span>Still needed for this engine: {status.missing.join(', ')}.</span>
              </p>
            )}
            <Field title="Engine" hint="How a turn is heard, thought and spoken.">
              <div className="asst-engine-list" role="radiogroup" aria-label="Engine">
                {ENGINES.map((e) => (
                  <label key={e.id} className="asst-engine">
                    <input type="radio" name="va-engine" checked={v.engine === e.id} onChange={() => void patch({ engine: e.id })} />
                    <span className="asst-engine-text">
                      <span className="asst-engine-name">
                        {e.name}
                        {status && !status.ready[e.id] && <span className="asst-engine-note"> · not ready</span>}
                      </span>
                      <span className="asst-engine-note">{e.note}</span>
                    </span>
                  </label>
                ))}
              </div>
            </Field>
            {v.engine === 'pipeline' && (
              <>
                <SelectRow title="Listen with" value={v.listen} options={LISTEN} onChange={(x) => void patch({ listen: x as VoiceSettings['listen'] })} />
                <SelectRow title="Speak with" value={v.speak} options={SPEAK} onChange={(x) => void patch({ speak: x as VoiceSettings['speak'] })} />
              </>
            )}
            {v.engine !== 'realtime' && (
              <TextRow
                title="Brain model"
                hint="The model of the assistant’s NextCode chat. Empty: NextCode’s default."
                value={v.brainModel}
                suggestions={BRAIN_MODELS}
                onCommit={(x) => void patch({ brainModel: x })}
              />
            )}
            <SelectRow
              title="OpenAI provider"
              hint="For OpenAI Realtime, GPT-Live and OpenAI speech. The key stays on the hub; add one in Settings › Providers."
              value={v.provider}
              options={[['', 'None'], ...providers.map((p) => [p.id, p.name] as [string, string]), ...(v.provider && !providers.some((p) => p.id === v.provider) ? [[v.provider, v.provider] as [string, string]] : [])]}
              onChange={(x) => void patch({ provider: x })}
            />
            {v.engine === 'realtime' && <SelectRow title="Realtime model" value={v.realtimeModel} options={REALTIME_MODELS.map((m) => [m, m])} onChange={(x) => void patch({ realtimeModel: x })} />}
            {v.engine === 'live' && <SelectRow title="Live model" value={v.liveModel} options={LIVE_MODELS.map((m) => [m, m])} onChange={(x) => void patch({ liveModel: x })} />}
            {usesOpenAIVoice && <SelectRow title="OpenAI voice" value={v.openaiVoice} options={OPENAI_VOICES.map((m) => [m, cap(m)])} onChange={(x) => void patch({ openaiVoice: x })} />}
            {v.engine === 'pipeline' && v.speak === 'piper' && <SelectRow title="Piper voice" value={v.piperVoice} options={PIPER_VOICES} onChange={(x) => void patch({ piperVoice: x })} />}
            <SelectRow
              title="Language"
              hint="The language the assistant hears and speaks."
              value={v.language}
              options={[
                ['id', 'Bahasa Indonesia'],
                ['en', 'English'],
              ]}
              onChange={(x) => void patch({ language: x as VoiceSettings['language'] })}
            />
            <IdleRow value={v.idleCloseSec} onCommit={(n) => void patch({ idleCloseSec: n })} />
            {status && <CostRow monthCost={status.monthCost} budget={status.budget} />}
          </>
        )}
      </section>
      {v.assistant && (
        <section className="card settings-card" aria-labelledby="va-perm">
          <h3 id="va-perm" className="section-title">
            What the assistant may do without asking
          </h3>
          <p className="setting-hint">It can always read: what agents do, who needs you, their last answers, memory.</p>
          <SwitchRow title="Send messages" hint="To agents, the lead and NextCode chats." checked={v.allowSend} onChange={(x) => void patch({ allowSend: x })} />
          <SwitchRow title="Open pages" hint="Boards, the Code view, memory, settings and NextCode chats." checked={v.allowOpen} onChange={(x) => void patch({ allowOpen: x })} />
          <SwitchRow
            title="Actions that cannot be undone"
            hint="Answer an agent’s question or permission, stop an agent. When off, it asks you “yes?” first."
            checked={v.allowRisky}
            onChange={(x) => void patch({ allowRisky: x })}
          />
        </section>
      )}
      {v.assistant && status && (
        <section className="card settings-card" aria-labelledby="va-local">
          <h3 id="va-local" className="section-title">
            Engines on the hub
          </h3>
          <p className="setting-hint">Free and private: the audio stays on your hub. The hub installs the ones the assistant uses by itself; Whisper is built there, which needs cmake and a C++ compiler.</p>
          {LOCAL.map((l) => (
            <LocalRow key={l.id} name={l.name} does={l.does} st={status.local[l.id]} busy={busy === l.id} onInstall={() => void local(l.id, true)} onRemove={() => void local(l.id, false)} />
          ))}
        </section>
      )}
    </>
  );
}

function Field({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="setting-row asst-field">
      <div className="setting-text">
        <span className="setting-title">{title}</span>
        {hint && <span className="setting-hint">{hint}</span>}
        <div className="asst-field-body">{children}</div>
      </div>
    </div>
  );
}

function SelectRow({ title, hint, value, options, onChange }: { title: string; hint?: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <SettingRow title={title} hint={hint} htmlFor={id}>
      <select id={id} className="control control-sm" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </SettingRow>
  );
}

function TextRow({ title, hint, value, suggestions, onCommit }: { title: string; hint?: string; value: string; suggestions: string[]; onCommit: (v: string) => void }) {
  const id = useId();
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => text.trim() !== value && onCommit(text.trim());
  return (
    <SettingRow title={title} hint={hint} htmlFor={id}>
      <input
        id={id}
        className="control control-sm"
        value={text}
        list={`${id}-list`}
        placeholder="Default"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
      <datalist id={`${id}-list`}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
    </SettingRow>
  );
}

function IdleRow({ value, onCommit }: { value: number; onCommit: (n: number) => void }) {
  const id = useId();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n) || n === value) return setText(String(value));
    const c = Math.min(900, Math.max(30, n));
    setText(String(c));
    onCommit(c);
  };
  return (
    <SettingRow title="Close after silence" hint="Seconds without speech before a session ends (30 to 900). Hiding the tab for a minute ends it too." htmlFor={id}>
      <input id={id} className="control control-sm" type="number" min={30} max={900} step={10} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
    </SettingRow>
  );
}

function CostRow({ monthCost, budget }: { monthCost: number; budget: number }) {
  const pct = budget > 0 ? Math.min(100, (monthCost / budget) * 100) : 0;
  return (
    <SettingRow title="This month" hint={budget > 0 ? 'The paid engines stop when the provider’s budget is spent.' : 'What the paid engines cost on the OpenAI provider.'}>
      <div className="asst-cost">
        <span>
          {money(monthCost)}
          {budget > 0 && ` of ${money(budget)}`}
        </span>
        {budget > 0 && (
          <div className="asst-progress" role="progressbar" aria-label="Budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
            <span style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
    </SettingRow>
  );
}

function localState(st: LocalEngine | undefined): string {
  switch (st?.state) {
    case 'installing':
      return st.progress != null ? `Installing… ${Math.round(st.progress * 100)}%` : 'Installing…';
    case 'ready':
      return 'Installed';
    case 'failed':
      return `Failed: ${st.error || 'unknown error'}`;
    default:
      return 'Not installed';
  }
}

function LocalRow({ name, does, st, busy, onInstall, onRemove }: { name: string; does: string; st: LocalEngine | undefined; busy: boolean; onInstall: () => void; onRemove: () => void }) {
  const state = st?.state ?? 'absent';
  return (
    <div className="asst-local">
      <div className="asst-local-text">
        <span className="asst-local-name">
          {name}
          {st?.sizeMB ? <span className="asst-local-state"> · about {Math.round(st.sizeMB)} MB</span> : null}
        </span>
        <span className="asst-local-state">{does}</span>
        <span className={`asst-local-state ${state === 'failed' ? 'is-failed' : ''}`}>{localState(st)}</span>
        {state === 'installing' && (
          <div className="asst-progress" role="progressbar" aria-label={`${name} install`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((st?.progress ?? 0) * 100)}>
            <span style={{ width: `${Math.round((st?.progress ?? 0) * 100)}%` }} />
          </div>
        )}
      </div>
      {state === 'ready' ? (
        <Button size="sm" variant="danger-ghost" icon="trash" loading={busy} onClick={onRemove}>
          Remove
        </Button>
      ) : (
        <Button size="sm" variant="secondary" icon="download" loading={busy || state === 'installing'} disabled={state === 'installing'} onClick={onInstall}>
          {state === 'failed' ? 'Try again' : 'Install'}
        </Button>
      )}
    </div>
  );
}
