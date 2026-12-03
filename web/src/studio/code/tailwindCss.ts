// Tailwind CSS's at-rules for the editor's own CSS, SCSS and Less service (Monaco's), which knows
// only standard CSS: without them `@utility`, `@theme` or `@apply` showed "Unknown at rule" in a
// Tailwind project's stylesheet. Given as custom data, they are known everywhere, suggested after
// `@` and explained on hover, while an at-rule that is really unknown is still marked.

import type * as Monaco from 'monaco-editor';

const docs = (text: string, path: string) => ({ kind: 'markdown' as const, value: `${text}\n\n[Tailwind CSS](https://tailwindcss.com/docs/${path})` });

/** Version 4's directives, then those version 3 still reads. */
export const TAILWIND_AT_RULES = [
  { name: '@theme', description: docs('Define the theme variables (colors, fonts, spacing, breakpoints) that make utility classes.', 'functions-and-directives#theme-directive') },
  { name: '@utility', description: docs('Add a custom utility class that works with variants such as `hover:` and `lg:`.', 'functions-and-directives#utility-directive') },
  { name: '@variant', description: docs('Apply a Tailwind variant to styles in your CSS.', 'functions-and-directives#variant-directive') },
  { name: '@custom-variant', description: docs('Add a custom variant to the project.', 'functions-and-directives#custom-variant-directive') },
  { name: '@apply', description: docs('Inline existing utility classes into your own CSS.', 'functions-and-directives#apply-directive') },
  { name: '@source', description: docs('Name sources that Tailwind’s automatic class detection does not find.', 'functions-and-directives#source-directive') },
  { name: '@reference', description: docs('Import a stylesheet for reference only (for `@apply` and `@variant`), without adding its CSS.', 'functions-and-directives#reference-directive') },
  { name: '@plugin', description: docs('Load a legacy JavaScript plugin.', 'functions-and-directives#plugin-directive') },
  { name: '@config', description: docs('Load a legacy JavaScript configuration file.', 'functions-and-directives#config-directive') },
  { name: '@tailwind', description: docs('Insert Tailwind’s `base`, `components`, `utilities` and `variants` styles (version 3).', 'functions-and-directives') },
  { name: '@layer', description: docs('Put custom styles in a layer: `base`, `components` or `utilities`.', 'functions-and-directives') },
  { name: '@screen', description: docs('A media query for one of the theme’s breakpoints by name (version 3).', 'functions-and-directives') },
  { name: '@responsive', description: docs('Responsive variants of the classes inside (version 1 and 2).', 'functions-and-directives') },
  { name: '@variants', description: docs('Variants of the classes inside (version 1 and 2).', 'functions-and-directives') },
];

/** Gives the CSS, SCSS and Less services Tailwind's at-rules, keeping the rest of their options. */
export function addTailwindAtRules(monaco: typeof Monaco) {
  for (const d of [monaco.css.cssDefaults, monaco.css.scssDefaults, monaco.css.lessDefaults]) {
    d.setOptions({ ...d.options, data: { ...d.options.data, useDefaultDataProvider: true, dataProviders: { ...d.options.data?.dataProviders, tailwindcss: { version: 1.1, atDirectives: TAILWIND_AT_RULES } } } });
  }
}
