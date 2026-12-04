// Makes the engine settings.voice.engine names (docs/API-voice.md §1).

import type { Engine, EngineOptions } from '../types';
import { LiveEngine } from './live';
import { PipelineEngine } from './pipeline';
import { RealtimeEngine } from './realtime';

export function createEngine(opts: EngineOptions): Engine {
  switch (opts.session.engine ?? opts.settings.engine) {
    case 'realtime':
      return new RealtimeEngine(opts);
    case 'live':
      return new LiveEngine(opts);
    default:
      return new PipelineEngine(opts);
  }
}
