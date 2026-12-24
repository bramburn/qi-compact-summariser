# Changelog

## [0.9.6] - 2026-12-24

### Changed

- **ScaleDown direct route now supports qi's chunk-safe sequential folding
  (ADR-0013 addendum, ADR-0011, R-SUMMODEL-007/027/028/034).** Previously,
  `handleSessionBeforeCompact()` flattened the entire direct-route transcript
  into a single user message (`shapePreparationForPlainText`) so one JSON
  envelope could be unwrapped after `compact()` returned. Because qi's
  `generateSummaryWithUsage()` skips chunking and split-and-retry whenever
  `messages.length < 2`, large contexts (e.g. 500k tokens) were sent in one
  request against ScaleDown's 4000-token output cap and failed immediately on
  truncation.
- `streamScaleDownDirect()` (`src/scaledown-stream.ts`) now unwraps each
  response's ScaleDown JSON envelope via `unwrapScaleDownSummary()` (fail-closed
  with `422:` on malformed payloads) and maps an inner `finish_reason: "length"`
  to `stopReason: "length"` even when the outer finish reason is `"stop"`.
  Adapted direct-route compactions (`src/summarise.ts`) now use
  `shapeGatewayPreparation()` and `shapeScaleDownGatewayModel()`, preserving
  message boundaries, segmenting oversized messages, and shaping `contextWindow`
  to the 48k-token chunk target (`QI_SCALEDOWN_CHUNK_TOKENS` to override) so qi
  folds chunks sequentially with plain-text `<previous-summary>` and can
  split-and-retry any truncated chunk.
- **Length-failure diagnostics and `/compact-model status`:** `length` failures
  in `src/summarise.ts` now report the failed span and chunk target alongside
  the session-model fallback; `/compact-model status` reports the chunk target
  for adapted direct ScaleDown models; `/compact-model test` accepts unwrapped
  plain text from the adapted direct transport.
- User-visible impact: direct-route ScaleDown compactions on large sessions now
  chunk and split-and-retry through qi's sequential folder instead of sending
  the whole context in one unchunked call. Note that ScaleDown's upstream
  4000-token output cap and qi's sequential-folding prompt growth still bound
  how much context can fit in one summary before falling back to the session
  model.
- Tests: `test/scaledown-stream.test.ts` (per-call unwrapping, inner-length
  mapping, fail-closed malformed envelope, end-to-end `hostCompact` sequential
  folding and split-and-retry), `test/summarise-scaledown.test.ts` (chunk-safe
  shaping and length-error diagnostics on adapted direct route), and
  `test/command.test.ts` (`status` chunk target and `test` unwrapped probe).

## [0.9.5] - 2026-12-24

### Fixed

- **A transient 429 no longer fails compaction on the first attempt (W-47,
 R-SUMMODEL-006 status note, R-SUMMODEL-029).** `compact()` forwards its
 `retry` argument straight to qi's `retryAssistantCall()`, where `undefined`
 means `maxAttempts = 0`. The hook passed `undefined` under the comment "use
 the host default policy", which actually disabled every retry, so ScaleDown's
 `429: Max queue length has been reached` (their summarize queue is full at
 admission) became an immediate warning and session-model fallback. The hook
 now passes qi's own `settings.retry` policy read through
 `SettingsManager.getRetrySettings()` (`src/retry-policy.ts`), on both the
 adapter call and the session-model fallback, so 429/5xx failures back off
 with the same exponential delay qi's built-in compaction uses. The extension
 supplies only the policy object; retry execution stays host-owned.
- **429 / queue-full has its own error class and warning.**
 `classifyCompactionError` gained a `rate_limit` class (`429`, `rate limit`,
 `too many requests`, `max queue length`). When qi's retries are exhausted the
 user sees `Compaction summariser <ref> was rate-limited (…)` and the
 OpenRouter-route advice, instead of the generic `Compaction with … failed`
 wording.
- User-visible impact: a ScaleDown queue-full burst now rides out through qi's
 retry/backoff instead of skipping the configured summariser for that
 compaction. No configuration change is needed; `settings.retry.enabled:
 false` still disables retries exactly as before.
- Tests: `test/retry-policy.test.ts` (policy pass-through, disabled policy,
 junk values, unreadable settings), `test/errors.test.ts` (429 mapping), and
 `test/summarise-scaledown.test.ts` (policy forwarded to `compact()`, 429
 warning wording).

## [0.9.4] - 2026-12-22

### Changed

- **The ScaleDown direct route's output cap is 4000 tokens, not 1000
 (ADR-0009 addendum 3, R-SUMMODEL-026 AC2, R-SUMMODEL-037 AC1).** Probing
 `POST https://api.scaledown.ai/v1/chat/completions` on 2026-12-22 showed the
 published 1000-token cap is stale: `max_tokens: 4000` is honoured (~10.9k
 chars) and the inner notice names 4000 as the limit, while `max_tokens: 16384`
 is accepted yet still stops at 4000. `SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS` and
 `SCALEDOWN_DIRECT_MAX_TOKENS` are now 4000, so a direct-route model that
 advertises 4000 gets the same budget as the OpenRouter gateway route instead
 of silently truncated summaries. Registry values remain an upper bound; the
 transport still never sends more than the cap, and the inner
 `finish_reason: "length"` stays the authoritative truncation signal.
- User-visible impact: the `/compact-model` picker now shows `out 4k` for a
 direct-route ScaleDown model (was `out 1k`), `/compact-model test` reports
 `budget 4000`, and the truncation warning interpolates the constant
 (`4000-token direct-API cap`) so it cannot drift again. Direct-route setups
 should raise `maxTokens` to 4000 in `~/.qi/agent/models.json` to benefit;
 `DEFAULT_OUTPUT_TOKENS` stays 1000 for a registry that advertises no budget.
- README (routes table, recommendation, trade-off), ADR-0009, ADR-0013, and
 R-SUMMODEL-026/037 no longer describe a 1000-token direct cap. Tests in
 `test/scaledown.test.ts`, `test/scaledown-stream.test.ts`,
 `test/candidates.test.ts`, `test/command.test.ts`, and
 `test/summarise-scaledown.test.ts` pin the 4000 budget.

## [0.9.3] - 2026-12-18

### Added

- **Non-streaming transport for ScaleDown's direct route (ADR-0013, R-SUMMODEL-037).**
 qi evaluates compaction through a streaming interface, while
 `api.scaledown.ai` rejects streaming requests (`400 Streaming is not supported
 for this model`, W-40). The extension now registers a `streamSimple` transport
 for every direct-route ScaleDown provider and also passes it to `compact()` as
 `streamFn` (host verification showed `completeSummarization()` bypasses the
 provider registry when no `streamFn` is supplied). The transport makes one
 non-streaming request (`stream` omitted, no tools or sampling parameters,
 `max_tokens <= 1000`), replays the answer as synthetic assistant-message
 events, maps usage/cost, and handles aborts and timeouts without throwing.
- The direct ScaleDown route is now selectable. `/compact-model`, `status`, the
 `/compact-model test` probe, and proactive compaction all work when the
 provider transport was registered. Candidate rows show
 `non-streaming transport` instead of `streaming unsupported`.
- `test/scaledown-stream.test.ts` covers request shaping, the 1000-token cap,
 verbatim envelope/event order, usage mapping, truncation and HTTP error
 classification, abort/timeout behavior, empty transcripts, and idempotent
 registration.

### Changed

- The ScaleDown direct-route selection refusal, status warning, probe guard, and
 proactive inertness now apply only to providers whose transport was **not**
 registered (R-SUMMODEL-035 unchanged for unadapted providers). Registration
 failures degrade to the previous fail-closed behavior.
- Streaming-400 responses are classified as capability failures and, when an
 adapted transport is bypassed, the warning names `/compact-model` re-selection.
- ADR-0013, status notes on R-SUMMODEL-006/035, and the ScaleDown section of the
 README describe the transport and its limits.

### Fixed

- ScaleDown's direct route no longer has to be avoided as a workaround. Summary
 JSON envelopes are still passed through verbatim so the existing unwrap and
 inner `finish_reason: "length"` guard remain the single parser and truncation
 check.

- **Background compaction no longer destroys its own replacement
 (ADR-0014, R-SUMMODEL-038).** The host discards any in-flight background
 summarisation when a newer compaction request arrives
 (`compactInBackground()` and blocking `compact()` both start with
 `_abortBackgroundCompaction()`, as do the host's own threshold and overflow
 auto-compaction). The host guards its own threshold launcher against
 double-launching, but an extension cannot observe that background state, so
 the proactive watcher re-requested the summary at the next turn end,
 discarding a nearly-finished high-token summary and re-racing the same
 window until one compaction failed. The proactive trigger is now inert while
 an extension flight or pending proactive request is live and for 60 seconds
 after a supersede. This is the "Background compaction discarded" cycle.
- A supersede is recorded on the session and announced once per burst at
 `info` severity: "Previous background summary was superseded by a newer
 compaction request; re-summarising." It still issues exactly one fresh host
 `compact()` call, and abort-shaped outcomes never reach the warning or error
 channel.
- Abort detection now recognises the bare host forms `Operation aborted`,
 `Operation was aborted`, and `This operation was aborted`, plus structured
 non-`Error` rejections carrying `name`/`code`/`message`, without changing
 which messages classify as transient, capability, length, billing, or
 request.
- Pin-down verdict for the red `Operation aborted` box (ADR-0014 Context): in
 the installed host that string is only produced by the tool layer when the
 turn's abort signal fires, and the only compaction path that aborts a live
 turn is blocking `compact()`. Interactive `/compact` uses
 `compactInBackground()`, and every `ctx.compact(` call site in this extension
 passes `background: true`, so the turn abort is not extension-caused and
 cannot be prevented from this repository (ADR-0001). README documents the
 distinction and the non-destructive path.
- `test/proactive-supersede.test.ts` covers inertness while a flight or
 proactive wait is live, the cooldown window, one notice per supersede burst,
 the single replacement call, silent waiter-signal aborts, and the proactive
 cooldown on a host discard. No changed expectations in existing tests other
 than the new abort rows in `test/errors.test.ts`; no state-schema change
 (still v4), no migration required.

## [0.9.2] - 2026-12-07

### Fixed

- A superseded compaction no longer surfaces as `Warning: Compaction failed:
 Summarization failed: The operation was aborted.` On every abort it observes
 (entry, adapter call, session-model fallback, dead-flight wait, coalesced
 wait), the extension now returns `{ cancel: true }`. qi maps that to
 `Compaction cancelled` and reports it silently instead of re-running its own
 summary with an already-aborted signal (R-SUMMODEL-009, ADR-0012).
- Abort detection now walks wrapped and cause-chained errors, so a fetch
 `AbortError` inside a provider error is classified as a cancellation rather
 than a transient/other failure.
- Coalesced flights distinguish owner aborts from failures: a live waiter drops
 a dead owner flight and issues a fresh call, while only the waiter's own abort
 cancels. Proactive `ctx.compact` errors are silent for aborts and the host's
 typed-skip messages, and an aborted watcher flight no longer stays populated.

**Known limitation:** when the extension abstains entirely (a healthy
non-adapter qi `compactionModel`, per ADR-0010), the host still owns compaction
and a superseded host-owned run can surface the host's own misclassified-abort
warning. That residual is a qi-core bug and is not fixable from this extension.

## [0.9.1] - 2026-12-06

### Fixed

- A large un-compacted span no longer goes to the OpenRouter/Kilo gateway as one giant request. The gateway route flattens **per message** (boundaries/order preserved, tool calls and results rendered as text), so qi's chunker, sequential folding, and split-and-retry engage. ADR-0011 records the host evidence (G1/G2/G3).
- The gateway chunk target is **48000 input tokens** (was a 200k window), with `contextWindow` derived from qi's real `floor(window * 0.4)` formula. `QI_SCALEDOWN_CHUNK_TOKENS` overrides it, clamped to [16000, registry ceiling]; the window is never raised.
- Oversized messages (for example a 100k-token `repomix`/`read` output) are split on newline boundaries into `[part i/n]` user messages, so one giant result cannot form an unsplittable chunk.
- **Fallback under unified settings:** when qi's `compactionModel` is the ScaleDown model (or a capability-blocked ref), a failed adapter call now runs one `compact()` with the **session model** and the unmutated preparation instead of handing back to the same broken model unadapted. Later compactions recover silently; aborts stay silent.
- **Direct-route guard:** `/compact-model` refuses to persist `scaledown-direct/*` (the direct API rejects streaming, W-40) and names the OpenRouter route; candidate rows say "streaming unsupported"; `status` warns when the direct route is already persisted; proactive compaction is inert for it.
- Transient (500/504) and truncation warnings report the failed span (messages, `tokensBefore`, chunk target) and, when no summary has ever been persisted, the unsticking recipe.
- `/compact-model status` reports the gateway chunk target and the active-window scope.

## [0.9.0] - 2026-12-06

### Changed (breaking)

- qi's `compactionModel` setting is now the single source of truth (R-SUMMODEL-030..033, ADR-0010). `/compact-model` writes it through the documented `SettingsManager.setCompactionModel()` API instead of persisting an extension-owned selection.
- The setting is **global**: a selection applies to every session on the machine, not just the current project. Running sessions pick it up after `/reload` or restart; new sessions use it immediately.
- The extension only intercepts compaction for a session-only write-failure fallback, a resolvable `QI_COMPACT_MODEL`, or a ScaleDown adapter model in qi's setting. Every other case abstains so qi owns compaction (`replayPrefix`, host credentials).
- `/compact-model host` / `clear` / `reset` clear qi's setting (compaction falls back to each session's model); they no longer clear a second extension selection.
- `status` reports one persisted argument, the env override, any session-only fallback, and the effective winner.

### Added

- State v4 (`{ version: 4, selection: null, proactiveThreshold?, updatedAt }`) with a lazy, merge-gated v3 -> v4 import. A v3 selection is imported only when qi has no setting; an existing setting wins. A failed settings write leaves the v3 file untouched and retries on the next load.
- `bun run migrate-state` outcomes: `missing`, `already-v4`, `migrated`, `imported`, `superseded`, `import-failed`, `quarantined`.
- Byte-identical `state.json.v3.bak` and README rollback instructions for the imported global key.

### Fixed

- A corrupt or unreadable global settings file is detected before writing (pre-drain) and after `flush()` (post-drain), so `/compact-model` never reports a write that silently did nothing.
- OpenRouter/Kilo ScaleDown responses are accepted as plain markdown: the gateway strips ScaleDown's `{summary, finish_reason}` envelope (verified live). The direct route stays fail-closed on non-JSON output.
- ScaleDown's **direct** API rejects qi's streaming compaction request (`400 Streaming is not supported for this model`). That permanent incompatibility now produces one actionable warning naming the OpenRouter route and blocks the ref for the session instead of repeating a bare `400 status code (no body)`. README now marks the direct route as unsupported on qi >= 0.85 and recommends `openrouter/scaledown/summarize`.

## [0.8.0] - 2026-12-03

### Added

- ScaleDown `summarize` adapter (R-SUMMODEL-026..029, ADR-0009): the transcript is flattened to one plain-text user message, so tool-free summarisers no longer fail with `400 Tool calls and tool messages are not supported`.
- Route-aware output budgets: the direct API is clamped to its documented 1000-token hard cap; OpenRouter/Kilo keep the registry-advertised budget (4000 for `scaledown/summarize`).
- Envelope unwrapping: the persisted summary is the parsed `summary` field (plus host file-op tags), never the raw JSON, and an inner `finish_reason: "length"` is rejected even when the outer reason is `"stop"`.
- Error taxonomy gains `billing` (402) and `request` (422 / "no input text"); 500 is now transient alongside 502/503/504.
- `/compact-model test` probes ScaleDown with a plain user message, unwraps the envelope, and reports the route and effective budget.
- The picker shows and ranks ScaleDown by its route-aware output budget.

## [0.7.0] - 2026-12-03

### Added

- Proactive threshold compaction: at 75% context usage (configurable with `QI_COMPACT_THRESHOLD`) the extension asks the host for a background compaction, and the next turn waits for the summary in flight (R-SUMMODEL-022/023, ADR-0008).
- Capability abstention: a summariser that rejects tool messages with a permanent 4xx is blocked for the session after one actionable warning, so qi's built-in compaction recovers instead of overflow recovery dead-ending (R-SUMMODEL-024).
- Recoverable flight lifecycle: `ownerSignal`/`kind` on flights, abort-aware waits, `"default"`-key serialisation, and a bounded grace before dropping a dead flight (R-SUMMODEL-025).
- `src/errors.ts`: shared `abort | transient | capability | length | other` taxonomy (no retries).
- `QI_COMPACT_DEBUG=1` structured lifecycle logging on stderr.
- `/compact-model test` now sends a minimal tool-call + tool-result pair, so tool-incompatible models fail the probe instead of the next compaction.
- State v3 with optional `proactiveThreshold`; lazy v2 -> v3 migration keeps a one-time `state.json.v2.bak`.

### Fixed

- `/compact` no longer coalesces into an aborted or hung flight and silently does nothing; the next invocation issues a fresh host call.
- Same-key flights of different kinds no longer share the wrong summarisation result.
- A `Summarization failed: The operation was aborted.` abort is now silent (R-SUMMODEL-009) instead of producing a fallback warning.
- README now maps each line of the compaction failure cascade to its cause and remedy.

## [0.6.0] - 2026-12-02

### Added

- Durable cross-session selection: `session_start` hydrates the session cache from disk and every `/compact-model` change is written through before success is reported (ADR-0007).
- v2 state schema (`{ version: 2, selection, updatedAt }`) with strict validation, corrupt-file quarantine (`state.json.corrupt-<timestamp>`), and a lazy v1 -> v2 migration that keeps a one-time `state.json.v1.bak` backup.
- `bun run migrate-state` (merge-gated) to run the v1 -> v2 migration explicitly; safe to re-run and never creates a file when none exists.
- `src/storage.ts`: runtime-agnostic `node:fs/promises` primitives with total reads and atomic temp-file+rename writes.

### Changed

- State persistence no longer requires Bun. It uses `node:fs/promises`, which Bun implements natively, so the extension persists identically under Bun and Node >= 22.19. `src/bun.ts` is deleted.

### Fixed

- A crash during a state write can no longer corrupt the file: the write now targets a sibling temp file and renames over the target.
- A failed persistence write keeps the choice for the current session and warns once, instead of repeating the warning on every selection.

## [0.5.0] - 2026-12-02

### Fixed

- Concurrent compactions no longer overload the provider. A threshold-triggered background compaction and a manual `/compact` used to start two parallel summarisation calls, which the endpoint answered with `error code: 504`; the extension now coalesces same-preparation duplicates and serialises different ones (R-SUMMODEL-019, ADR-0006).
- Transient provider failures (502/503/504, timeouts, connection resets) produce one warning that names the timeout and the built-in fallback instead of a bare error cascade (R-SUMMODEL-021).

### Added

- `src/inflight.ts`: per-session single-flight guard primitives (`flightKey`, `isTransientProviderError`) and in-memory flight state on the summariser session.
- One info notice per duplicate-request burst (R-SUMMODEL-020).
- ADR-0006 and requirements R-SUMMODEL-019, R-SUMMODEL-020, and R-SUMMODEL-021.

## [0.4.0] - 2026-11-18

### Changed

- An extension selection that equals qi's built-in `compactionModel` now abstains instead of calling `compact()`, preserving host-only behaviour including `replayPrefix`.
- `/compact-model host` clears both the in-session and persisted selection and reports what qi will use.
- `/compact-model status` reports the extension selection, qi's setting, and the effective winner.
- `/compact-model test` probes the effective model and names which argument supplied it.

### Added

- `src/effective.ts`: one decision point that reconciles the extension selection with qi's `compactionModel` and abstains on equality.
- `src/host-setting.ts`: the single adapter for qi's `{ provider, modelId }` setting, read through the exported `SettingsManager`.
- ADR-0005 and requirements R-SUMMODEL-016, R-SUMMODEL-017, and R-SUMMODEL-018.

### Fixed

- A stale extension selection no longer silently overrides a model chosen in qi's own settings; a genuine override emits one advisory per session.
- Repeated automatic compactions no longer repeat the override advisory.

## [0.3.0] - 2026-11-11

### Changed

- `/compact-model` opens qi's own `ModelSelectorComponent` in the TUI - the same picker `/model` and the settings model submenus render - instead of an extension-drawn lookalike. Chrome, ranking, search semantics, availability filtering and key handling all come from the host.
- The host selector is opened with `skipHeaderWrite` and an empty scoped-model list, so choosing a summariser never rewrites the session model or implies session scoping.
- `/compact-model <query>` pre-fills the host selector's search box, matching `/model <query>`.
- The extension's own searchable list is now the second fallback, used only when no model runtime is reachable from `ctx.modelRegistry`; the two-level drill-down remains the floor.

### Added

- `src/host-picker.ts`: resolves the host `ModelRuntime` behind the registry (public accessor first, then the field the registry already holds) and builds the host selector with injectable construction for tests.
- Tests that drive the real host component: prefill, Enter selects, Escape cancels, session header untouched, and command-level routing with and without a runtime.
- README section explaining why qi omits some provider models (the OpenRouter `tools` filter) and how to add one through `models.json`.

## [0.2.0] - 2026-11-11

### Added

- `/compact-model` slash command with fuzzy argument completions for choosing the model used to summarise compaction context.
- `session_before_compact` hook that delegates to the host's exported `compact()` with the selected model, leaving budget clamping, chunked map-reduce, split-and-retry, and the truncation guard in the host.
- Selection resolution order: session override, then `QI_COMPACT_MODEL`, then the persisted state file.
- `/compact-model status`, `list`, `clear`, and `test` subcommands.
- Extension-owned, versioned selection state at `<agentDir>/extensions/qi-compact-summariser/state.json`, written atomically and read totally.
- Forwarding of `compaction.summaryMaxTokens` and `compaction.summaryThinking` so switching summariser model does not change the summariser budget or thinking level.
- Searchable `/compact-model` picker rendered through `ctx.ui.custom`: live filtering as you type, highlight reset to the first match, Enter to select, Escape to cancel.
- `src/search.ts` mirroring qi's `/model` selector search text (`getModelSelectorSearchText`), with `src/picker.ts` containing the searchable component.
- Two-level provider-then-model drill-down fallback over `ctx.ui.select`, with paging for providers larger than one viewport.

### Fixed

- Picker selection is resolved by index instead of by rendered label, so two candidates with identical labels are both selectable.
- The command falls back to the two-level drill-down when the custom picker cannot be created or throws, instead of failing with an error.
- Candidate ranking now matches qi's `/model` selector, so provider-prefixed queries such as `openai/gpt-5` outrank proxy-provider ids such as `openrouter/openai/gpt-5`.

### Changed

- `filterCandidates` now builds its search text with `getModelSelectorSearchText` semantics instead of a bare `provider/id name` string.