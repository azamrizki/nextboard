---
name: conventional-commits
description: Write commit messages in Conventional Commits 1.0.0 form. Use whenever you write, suggest or review a commit message.
---
# Conventional Commits 1.0.0

<type>[(scope)][!]: <description>

[body]

[footer(s)]

## Type (required)
- feat: a new capability for users → minor release
- fix: a bug fix → patch release
- docs, style (formatting only), refactor (same behaviour), perf, test,
  build (build system, dependencies), ci, chore (anything else), revert
- If a change fits several types, prefer splitting it into several commits.

## Header
- scope: optional, one short lower-case noun for the part changed: fix(db):
- description: imperative ("add", not "added"), lower case, no trailing period.
- Whole header at most 72 characters; name what changes, never "update files".

## Body (optional)
- One blank line after the header. Say why, and what the header cannot say.
- Wrap at 72 characters. Do not list files or narrate the diff.

## Breaking changes → major release
- Add ! before the colon, and/or a footer: BREAKING CHANGE: <what breaks, what to do>.
- BREAKING CHANGE is upper case (BREAKING-CHANGE is the same).

## Footers
- token: value or token #value, e.g. Refs: #123, Reviewed-by: Name.
- revert: header "revert: <original header>", footer Refs: <sha>.

## Examples
feat(api)!: drop the v1 token endpoint
fix(parser): accept empty arrays
docs: correct the install steps

## Release mapping (semantic-release)
fix → patch · feat → minor · ! or BREAKING CHANGE → major · other types → no release.
