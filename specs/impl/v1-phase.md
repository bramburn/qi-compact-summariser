# Implementation plan: v1

## Work items

| ID | Work item | Depends on | Realises | Verified by |
| --- | --- | --- | --- | --- |
| W-01 | Extension scaffold: package manifest, `qi.extensions`, typecheck and lint wiring | - | R-SUMMODEL-013 | `bun run check` |
| W-02 | Selection state store: versioned file, atomic write, total read | W-01 | R-SUMMODEL-005 | `test/config.test.ts` |
| W-03 | Precedence resolution and registry lookup | W-02 | R-SUMMODEL-004, R-SUMMODEL-012 | `test/resolve.test.ts` |
| W-04 | Candidate enumeration, fuzzy filtering, budget display | W-03 | R-SUMMODEL-002, R-SUMMODEL-003 | `test/candidates.test.ts` |
| W-05 | `/compact-model` command, subcommands, argument completions | W-04 | R-SUMMODEL-001, R-SUMMODEL-003, R-SUMMODEL-004 | `test/command.test.ts` |
| W-06 | `session_before_compact` hook delegating to host `compact()` | W-03 | R-SUMMODEL-006, R-SUMMODEL-007, R-SUMMODEL-008, R-SUMMODEL-009, R-SUMMODEL-010 | `test/summarise.test.ts` |
| W-07 | Forward `compaction.summaryMaxTokens` / `summaryThinking` | W-06 | R-SUMMODEL-011 | `test/summarise.test.ts` |
| W-08 | Loader smoke test against the real host loader | W-05, W-06 | R-SUMMODEL-013 | `discoverAndLoadExtensions` script |
| W-09 | Install smoke test via `qi install <local path>` | W-08 | ADR 0002 | manual command |
| W-10 | README and changelog | W-05, W-06 | - | review |
| W-11 | Search text mirror (`src/search.ts`) and selector-variant ranking in `filterCandidates` | W-04 | R-SUMMODEL-003, R-SUMMODEL-014 | `test/search.test.ts`, `test/candidates.test.ts` |
| W-12 | Searchable `ModelPickerComponent` rendered through `ctx.ui.custom`, with live filter and row-0 reset | W-05, W-11 | R-SUMMODEL-003 | `test/picker.test.ts`, `test/command.test.ts` |
| W-13 | Two-level provider-then-model drill-down fallback over plain `ctx.ui.select`, with paging | W-05, W-11 | R-SUMMODEL-003 | `test/command.test.ts` |
| W-14 | Tests and docs for picker search, ranking, drill-down, and paging | W-11, W-12, W-13 | R-SUMMODEL-003, R-SUMMODEL-014 | `bun run test`, `bun run check` |
| W-15 | Host model selector reuse through `ctx.ui.custom`, with runtime resolution and ordered fallbacks | W-05, W-12, W-13 | R-SUMMODEL-015 | `test/host-picker.test.ts`, `test/command-host-picker.test.ts` |
| W-16 | Reconcile qi's `compactionModel` with the extension selection (abstain on equality, advisory on override, `/compact-model host`) | W-15 | R-SUMMODEL-016, R-SUMMODEL-017, R-SUMMODEL-018 | `test/effective.test.ts`, `test/summarise.test.ts`, `test/command.test.ts` |
| W-17 | Single-flight guard primitives (`src/inflight.ts`) and per-session flight state | W-16 | R-SUMMODEL-019 | `test/inflight.test.ts` |
| W-18 | Integrate the guard into the hook: coalesce same-preparation duplicates, serialise different preparations, one duplicate notice, transient-failure messaging | W-17 | R-SUMMODEL-019, R-SUMMODEL-020, R-SUMMODEL-021 | `test/summarise-concurrency.test.ts` |
| W-19 | Docs for concurrent compaction behaviour and the abstain-path limitation | W-18 | R-SUMMODEL-019, R-SUMMODEL-020, R-SUMMODEL-021 | review |

## Verification strategy

- Unit tests call the extension factory and handlers directly with stubbed
  `ExtensionAPI`, `ExtensionContext`, and model registry objects. No provider
  credentials, network, or paid tokens are used.
- The host `compact()` is injected, so its call arguments - including positional
  order - are asserted directly.
- Loading is verified with the host's own `discoverAndLoadExtensions`, which
  exercises the runtime alias map for `@bramburn/qi-coding-agent`.
- Installation is verified by running `qi install <path>` and `qi list` against a
  throwaway agent directory.

## Rollback

Remove the extension (`qi remove <source>`) and delete
`<agentDir>/extensions/qi-compact-summariser/`. No qi settings are written, so
nothing else needs reverting.

## Out of scope

- Branch-navigation summary model selection.
- Changing compaction defaults or the summariser prompt.
- Reading or writing the DeepSeek harness `replayPrefixSummarisation` setting.
- Adding a qi-side compatibility-manifest entry.
- npm publishing and release automation.
- Interactive TUI verification (no tmux available in the build environment).
  The picker path is covered by unit tests against `ctx.ui.select` and
  `ctx.ui.custom`, and by tests that construct and drive the real host
  `ModelSelectorComponent` without a terminal.
- Modifying qi's `ModelSelectorComponent` or `model-search.ts`; this repository
 mirrors the two pure search functions and never edits the host.
- Reading or writing qi's `compactionModel` setting. ADR 0005 reads it through the
  exported `SettingsManager` for reconciliation, but writing qi settings remains
  forbidden.