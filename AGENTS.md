# AGENTS.md — qi-compact-summariser

Notes for agents working in this repository.

## Commands

```bash
bun run check          # biome + tsc --noEmit
bun run test           # vitest run
bun run migrate-state  # ONLY from the main checkout, never from a worktree
```

`bun install --frozen-lockfile` sets up dependencies. Use `./node_modules/.bin/tsc --noEmit`
if `npx tsc` resolves the wrong binary.

## Repository layout

- `index.ts` — qi extension entry point (`session_start`, compaction hook wiring).
- `src/` — selection command, candidates, summarisation hook, ScaleDown providers/transport, proactive compaction, errors, session state.
- `test/` — Vitest suites; `test/helpers.ts` provides fake models/registries.
- `specs/` — requirements, ADRs, and `manifest.json`.
- `scripts/migrate-state.ts` — state migration (main checkout only).

## Hard rules

- **Always update `CHANGELOG.md` with an entry for every change.** Any behavior,
  API, documentation/spec, test, or tooling change must add or update an entry
  under `## [Unreleased]` (or the current release section when cutting a
  release). Include the reason, user-visible impact, and ADR/R-SUMMODEL
  references where applicable. Do not merge a change without a changelog entry.
- Never modify or import from the qi monorepo; it is read-only reference.
- Never run `scripts/migrate-state.ts` from a worktree. After merging, run it
  from the main checkout and expect `already-v4` or `missing`; stop on any other
  output.
- Keep the host responsible for chunking, retries, truncation, and persistence;
  do not add a second implementation of those in the extension.
- `event.preparation` must never be mutated. Aborts must return `{ cancel: true }`
  silently. The extension factory and compaction hook must never throw.
