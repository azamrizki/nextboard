// The diff of one file in the Git tab: Monaco's diff editor (the one the Code view's diff tabs
// use), read-only, unified or split. The two texts come from the caller: a commit and its parent,
// a ref and the working tree, two refs.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../../api';
import { currentTheme, FONT, languageFor, monaco } from '../../studio/code/monaco';

/** Unified or split, kept for every diff of the tab. */
export type DiffMode = 'unified' | 'split';

export function DiffModeToggle({ mode, onChange }: { mode: DiffMode; onChange: (m: DiffMode) => void }) {
  return (
    <div className="segmented sm gt-seg" role="radiogroup" aria-label="Diff layout">
      {(['unified', 'split'] as const).map((m) => (
        <button key={m} type="button" role="radio" aria-checked={mode === m} className="segmented-item" onClick={() => onChange(m)}>
          {m === 'unified' ? 'Unified' : 'Split'}
        </button>
      ))}
    </div>
  );
}

export function DiffView({ path, load, mode, fontSize, bar }: { path: string; load: () => Promise<[string, string]>; mode: DiffMode; fontSize: number; bar?: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const diffRef = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const models = useRef<monaco.editor.ITextModel[]>([]);
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!host.current) return;
    const diff = monaco.editor.createDiffEditor(host.current, {
      theme: currentTheme(),
      automaticLayout: true,
      fontFamily: FONT,
      fontSize,
      renderSideBySide: mode === 'split',
      useInlineViewWhenSpaceIsLimited: false,
      originalEditable: false,
      readOnly: true,
      ignoreTrimWhitespace: false,
      hideUnchangedRegions: { enabled: true },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: false,
      minimap: { enabled: false },
    });
    diffRef.current = diff;
    return () => {
      diff.setModel(null);
      diff.dispose();
      diffRef.current = null;
      models.current.forEach((m) => m.dispose());
      models.current = [];
    };
    // the editor lives as long as the view
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    diffRef.current?.updateOptions({ renderSideBySide: mode === 'split' });
  }, [mode]);

  useEffect(() => {
    let stop = false;
    setNote('');
    const language = languageFor(path) ?? 'plaintext';
    load()
      .then(([before, after]) => {
        if (stop) return;
        const next = [monaco.editor.createModel(before, language), monaco.editor.createModel(after, language)];
        diffRef.current?.setModel({ original: next[0], modified: next[1] });
        models.current.forEach((m) => m.dispose());
        models.current = next;
      })
      .catch((err) => {
        if (stop) return;
        diffRef.current?.setModel(null);
        models.current.forEach((m) => m.dispose());
        models.current = [];
        setNote(errorMessage(err));
      });
    return () => {
      stop = true;
    };
    // load names what to read: a new load is a new diff
  }, [load, path]);

  return (
    <div className="gt-diff">
      {bar}
      {note && (
        <div className="gt-msg" role="status">
          {note}
        </div>
      )}
      <div className="gt-monaco" ref={host} data-keep-escape="" />
    </div>
  );
}
