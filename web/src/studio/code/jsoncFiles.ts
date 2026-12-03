// Files written in JSON with comments (JSONC), as VS Code knows them: TypeScript's tsconfig.json,
// the .vscode folder's files, ESLint's and Babel's old configs and the like. Monaco's one JSON
// service would mark every comment in them ("Comments are not permitted in JSON") and every
// trailing comma. A schema that allows both is given to those files only, as VS Code does for
// tsconfig.json: a package.json with a comment is still marked, and a broken file still is.

import type * as Monaco from 'monaco-editor';

/** Globs of the JSONC files, matched against the file's URI. */
export const JSONC_FILES = [
  '**/tsconfig.json',
  '**/tsconfig.*.json',
  '**/tsconfig-*.json',
  '**/jsconfig.json',
  '**/jsconfig.*.json',
  '**/*.jsonc',
  '**/.vscode/*.json',
  '**/*.code-workspace',
  '**/.devcontainer.json',
  '**/.devcontainer/devcontainer.json',
  '**/devcontainer.json',
  '**/.eslintrc',
  '**/.eslintrc.json',
  '**/.babelrc',
  '**/.babelrc.json',
  '**/.swcrc',
  '**/.jshintrc',
  '**/.jscsrc',
  '**/turbo.json',
  '**/deno.json',
  '**/biome.json',
  '**/.oxlintrc.json',
  '**/typedoc.json',
  '**/api-extractor.json',
  '**/language-configuration.json',
];

/** File names without a .json extension that are JSONC: opened as JSON. */
export const JSONC_NAMES = ['.eslintrc', '.babelrc', '.swcrc', '.jshintrc', '.jscsrc'];

/** Gives the JSON service the schema that lets JSONC files have comments and trailing commas. */
export function allowJsoncComments(monaco: typeof Monaco) {
  const d = monaco.json.jsonDefaults;
  const others = (d.diagnosticsOptions.schemas ?? []).filter((s) => s.uri !== JSONC_SCHEMA);
  d.setDiagnosticsOptions({
    ...d.diagnosticsOptions,
    validate: true,
    schemas: [...others, { uri: JSONC_SCHEMA, fileMatch: JSONC_FILES, schema: { allowComments: true, allowTrailingCommas: true } as Record<string, unknown> }],
  });
}

const JSONC_SCHEMA = 'nextboard://schemas/jsonc.json';
