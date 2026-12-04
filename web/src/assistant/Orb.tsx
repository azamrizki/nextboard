// The assistant's orb (mockups/voice-assistant §1, §3): its colour says the state, its size follows
// the voice. Levels change many times a second: they set a CSS variable, React does not render.

import { useEffect, useRef } from 'react';
import { assistant } from './store';
import type { AssistantState } from './types';

/** The state the orb shows: talking to a NextCode chat and waiting is its own look. */
export type OrbLook = AssistantState | 'nextcode';

function useLevelVar<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const put = (mic: number, out: number) => ref.current?.style.setProperty('--asst-lvl', Math.min(1, Math.max(mic, out)).toFixed(3));
    const l = assistant.getLevels();
    put(l.mic, l.out);
    return assistant.subscribeLevels((x) => put(x.mic, x.out));
  }, []);
  return ref;
}

export function Orb({ look, size = 'md' }: { look: OrbLook; size?: 'sm' | 'md' | 'lg' }) {
  const ref = useLevelVar<HTMLSpanElement>();
  return (
    <span ref={ref} className={`asst-orb asst-orb-${size}`} data-look={look} aria-hidden="true">
      <span className="asst-orb-glow" />
      <span className="asst-orb-ball" />
    </span>
  );
}

/** A few bars that move with the voice, next to the state's words. */
export function Wave() {
  const ref = useLevelVar<HTMLSpanElement>();
  return (
    <span ref={ref} className="asst-wave" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5, 6].map((i) => (
        <span key={i} />
      ))}
    </span>
  );
}
