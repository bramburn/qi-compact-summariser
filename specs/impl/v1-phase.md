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
| W-20 | Runtime-agnostic storage primitives (`src/storage.ts`): total read, atomic temp+rename write; delete `src/bun.ts` | W-19 | ADR-0007 | `test/storage.test.ts` |
| W-21 | v2 state schema, strict validation, corrupt-file quarantine, lazy v1 to v2 migration with `.v1.bak` backup | W-20 | ADR-0007 | `test/config.test.ts`, `test/config-migration.test.ts` |
| W-22 | Write-through selection persistence and `session_start` hydration, with one persist-failure warning per session | W-21 | ADR-0007 | `test/session-hydration.test.ts`, `test/command-persist-failure.test.ts`, `test/command.test.ts` |
| W-23 | `scripts/migrate-state.ts` and `bun run migrate-state`, merge-gated | W-21 | ADR-0007 | manual run against a temp fixture; real run only after merge |
| W-24 | Docs: ADR-0007, README persistence section, CHANGELOG | W-20, W-21, W-22, W-23 | ADR-0007 | review |
| W-25 | Error taxonomy (`src/errors.ts`): abort/transient/capability/length with ordering pinned to the incident trace | W-24 | R-SUMMODEL-021, R-SUMMODEL-024 | `test/errors.test.ts` |
| W-26 | Flight recoverability: `ownerSignal`, `kind`, abort-aware `awaitFlight`, bounded `dropDeadFlight`, kind-aware coalescing, leak-proof lifecycle | W-25 | R-SUMMODEL-025 | `test/inflight.test.ts`, `test/summarise-concurrency.test.ts` |
| W-27 | Capability abstention: per-session blocked refs, one actionable warning, qi-setting advisory, tool-laden `/compact-model test` probe | W-26 | R-SUMMODEL-024 | `test/summarise-capability.test.ts`, `test/command.test.ts` |
| W-28 | Proactive threshold watcher and turn gate (`src/proactive.ts`, `turn_end`/`turn_start`) with bounded wait and inert paths | W-27 | R-SUMMODEL-022, R-SUMMODEL-023 | `test/proactive.test.ts` |
| W-29 | State v3 with optional `proactiveThreshold`, lazy v2 to v3 migration and merge-gated explicit migration | W-28 | ADR-0007, ADR-0008 | `test/config-migration-v3.test.ts`, `test/config.test.ts` |
| W-30 | ScaleDown adapter detection, route classification, transcript flattening, request shaping | W-29 | R-SUMMODEL-026 | `test/scaledown.test.ts` |
| W-31 | Response unwrapping with host file-op suffix preservation and fail-closed parsing | W-30 | R-SUMMODEL-027 | `test/scaledown.test.ts` |
| W-32 | Route-aware output budget (direct 1000, gateway registry-advertised) and options sanitising | W-31 | R-SUMMODEL-026, R-SUMMODEL-029 | `test/scaledown.test.ts`, `test/candidates.test.ts` |
| W-33 | Hook integration inside the flight: single host call, inner-length rejection, route-aware warnings, billing/request error classes | W-32 | R-SUMMODEL-027, R-SUMMODEL-028, R-SUMMODEL-029 | `test/summarise-scaledown.test.ts`, `test/errors.test.ts` |
| W-34 | Documented `SettingsManager.setCompactionModel()` write path, flush/error detection, and global scope (G1) | W-33 | ADR-0010, R-SUMMODEL-030 | `test/host-setting.test.ts` |
| W-35 | Single-argument precedence and interception rule: env/volatile fallback/adapter exception, always-abstain otherwise | W-34 | R-SUMMODEL-032, R-SUMMODEL-033 | `test/effective.test.ts`, `test/summarise-concurrency.test.ts` |
| W-36 | `/compact-model` write-through, clear, status, and volatile write-failure fallback | W-35 | R-SUMMODEL-030 | `test/command.test.ts` |
| W-37 | State v4 with merge-gated v3 selection import into qi settings, `.v3.bak`, retry on write failure | W-36 | R-SUMMODEL-031 | `test/config-migration-v4.test.ts`, `test/session-hydration.test.ts` |
| W-38 | Docs: unified selection, precedence, scope, reload caveat, rollback; 0.9.0 | W-37 | ADR-0010 | review |
| W-39 | Gateway plain-text unwrapping (OpenRouter/Kilo strip the ScaleDown envelope); direct route stays fail-closed | W-33 | R-SUMMODEL-027 (AC1b) | `test/scaledown.test.ts`, `test/summarise-scaledown.test.ts` |
| W-40 | Direct-route streaming incompatibility: one actionable warning naming the OpenRouter route, ref blocked for the session | W-39 | ADR-0009 addendum, R-SUMMODEL-028 | `test/summarise-scaledown.test.ts` |
| W-41 | Chunk-safe gateway shaping: per-message flatten, shaped `contextWindow` with `QI_SCALEDOWN_CHUNK_TOKENS`, direct route unchanged | W-40 | R-SUMMODEL-026 (AC1a/AC1b/AC6), ADR-0009 addendum 2 | `test/scaledown.test.ts`, `test/summarise-scaledown.test.ts` |
| W-42 | Span-size diagnostics in transient/truncation warnings and the gateway chunk window in `/compact-model status` | W-41 | R-SUMMODEL-021, ADR-0009 addendum 2 | `test/summarise-scaledown.test.ts`, `test/command.test.ts` |
| W-43 | 48k gateway chunk target with host-formula window shaping and oversized-message segmentation | W-42 | R-SUMMODEL-034, ADR-0011 | `test/scaledown.test.ts`, `test/summarise-scaledown.test.ts` |
| W-44 | Direct-route ScaleDown selection guard: refusal in `/compact-model`, candidate annotation, status warning, proactive inertness | W-43 | R-SUMMODEL-035, ADR-0011 | `test/command.test.ts`, `test/candidates.test.ts`, `test/proactive.test.ts` |
| W-45 | Session-model fallback when `hostRef` is ScaleDown/capability-blocked, including later blocked compactions | W-44 | R-SUMMODEL-007, R-SUMMODEL-008, R-SUMMODEL-035, ADR-0011 | `test/summarise-scaledown.test.ts`, `test/summarise-capability.test.ts`, `test/summarise-concurrency.test.ts` |
| W-46 | Abort terminates the intercepted host run: `{ cancel: true }` at every observation point, total abort detection, typed flight outcomes, silent proactive abort handling | W-45 | R-SUMMODEL-009, R-SUMMODEL-025, R-SUMMODEL-036, ADR-0012 | `test/abort-cancels-host-run.test.ts`, `test/errors.test.ts`, `test/inflight.test.ts`, `test/incident-replay.test.ts`, `test/proactive.test.ts`, `test/summarise-concurrency.test.ts` |

| W-47 | Direct non-streaming ScaleDown transport: one user message per host chunk, inner `finish_reason` -> `stopReason`, 4000 clamp | W-46 | R-SUMMODEL-037, R-SUMMODEL-038, R-SUMMODEL-040, ADR-0013 | `test/scaledown-direct.test.ts` |
| W-48 | Direct-mode resolution and exact ADR-0011 opt-out (`QI_SCALEDOWN_DIRECT=off`) | W-47 | R-SUMMODEL-039, ADR-0013 | `test/scaledown-direct.test.ts`, `test/summarise-scaledown.test.ts` |
| W-49 | Descending chunk ladder with same-rung 429 retry and one merged exhaustion warning | W-48 | R-SUMMODEL-041, R-SUMMODEL-042, ADR-0013 | `test/scaledown-direct.test.ts`, `test/summarise-scaledown.test.ts` |
| W-50 | `/compact-model status` direct route lines, gateway X2 warning, direct selection confirmation, free models + summarize probe | W-49 | R-SUMMODEL-043, R-SUMMODEL-044, ADR-0013 | `test/scaledown-direct.test.ts`, `test/command.test.ts` |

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
`<agentDir>/extensions/qi-compact-summariser/`. That directory also holds
`state.json.v1.bak`, `state.json.v2.bak`, and `state.json.v3.bak` (the original
bytes kept by the lazy migrations) and any `state.json.corrupt-*` quarantined
documents, so deleting it removes those artifacts too. State is written as v4
(ADR-0007, ADR-0008, ADR-0010); a v4 file is readable by this version only, and
restoring a v1/v2/v3 backup restores the previous selection shape (with the
optional proactive threshold absent).

Unifying selection means `/compact-model` writes one qi setting: the top-level
`compactionModel` key in the **global** settings file
(`<agentDir>/settings.json`, scope `global`). Rolling back past the v3 import
must clear that key manually; otherwise the host would keep using the imported
model (or the restored state would import again). Restoring a backup alone is
not sufficient.

## Out of scope

- Branch-navigation summary model selection.
- Changing compaction defaults or the summariser prompt.
- Reading or writing the DeepSeek harness `replayPrefixSummarisation` setting.
- Adding a qi-side compatibility-manifest entry.
- npm publishing and release automation.
- Direct ScaleDown transport is covered by unit tests with a stubbed `fetch`
(no live credential is required in CI) plus the live probes recorded in
`scripts/probe-scaledown.ts` and ADR-0013.

Interactive TUI verification (no tmux available in the build environment).
  The picker path is covered by unit tests against `ctx.ui.select` and
  `ctx.ui.custom`, and by tests that construct and drive the real host
  `ModelSelectorComponent` without a terminal.
- Modifying qi's `ModelSelectorComponent` or `model-search.ts`; this repository
 mirrors the two pure search functions and never edits the host.
- Writing any qi setting other than `compactionModel`. ADR 0010 authorizes
 writing that one global key through `SettingsManager.setCompactionModel()`, and
 only from a user action or the one-time v3 import; every other key stays
 read-only.
