// The header's Assistant button (docs/API-voice.md §7): only while the experimental assistant is on in
// Settings › Voice. Opens or ends the session; Ctrl+Space does the same (AssistantPanel.tsx).

import { fmt } from '../lib/keys';
import { useSettings } from '../store';
import { assistant, useAssistant } from './store';

export function AssistantButton({ compact }: { compact?: boolean }) {
  const enabled = !!useSettings()?.voice?.assistant;
  const v = useAssistant();
  if (!enabled) return null;
  const label = v.open ? (v.nextcode ? 'Assistant · NextCode' : 'Assistant') : 'Assistant';
  return (
    <button
      type="button"
      className={`asst-trigger ${v.open ? 'is-open' : ''} ${compact ? 'is-compact' : ''}`}
      aria-pressed={v.open}
      aria-label={v.open ? 'End the assistant (experimental)' : 'Assistant (experimental)'}
      title={`${v.open ? 'End the assistant' : 'Assistant (experimental)'} · ${fmt('Ctrl+Space')}`}
      onClick={() => assistant.toggle()}
    >
      <span className="asst-trigger-orb" aria-hidden="true" />
      {!compact && (
        <>
          <span className="asst-trigger-label">{label}</span>
          <span className="asst-trigger-tag" aria-hidden="true">
            experimental
          </span>
          <kbd className="asst-trigger-kbd" aria-hidden="true">
            {fmt('Ctrl+Space')}
          </kbd>
        </>
      )}
    </button>
  );
}
