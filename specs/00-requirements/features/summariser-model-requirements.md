# Requirements: summariser model selection

Domain: `summariser-model`

## R-SUMMODEL-001: Select a summariser model without changing the session model

Priority: must

Statement: The user can choose a model that is used only for compaction
summarisation. The active conversation model is unchanged.

Rationale: The summariser output budget is capped by `model.maxTokens`
(`packages/coding-agent/src/core/compaction/compaction.ts`, `generateSummaryChunk`),
so a small-output session model can make compaction fail outright with
`generation hit the token cap and the summary is incomplete`. Switching the
session model to fix compaction would change cost and behaviour for every turn.

Acceptance criteria:

- After selecting a different summariser model and running `/compact`, the
  session model reported by the host is unchanged.
- The compaction summary is produced by the selected model.

Source: user report.

## R-SUMMODEL-002: Candidates come from the host model registry

Priority: must

Statement: Every model the host knows about is selectable: built-in catalog
models, models added to `models.json`, and models registered by other
extensions. The extension does not parse `models.json` itself.

Acceptance criteria:

- A model present only in a `models.json` file appears in `/compact-model list`
  and can be selected.
- A model registered by another extension appears without changes to this
  extension.

Source: user requirement.

## R-SUMMODEL-003: Selection is discoverable and searchable

Priority: must

Statement: `/compact-model` opens a picker that accepts a typed query and
re-ranks candidates live, using the same search text construction and fuzzy
semantics as qi's `/model` selector. `/compact-model <query>` filters
candidates with the same semantics, and argument completion offers the same
candidates while typing.

Acceptance criteria:

- AC1: Typing inside the picker narrows the visible candidates without leaving
 the picker.
- AC2: After any change to the query, the highlighted candidate is the FIRST
 filtered candidate. The previous highlight index is never clamped into the new
 result set.
- AC3: For the query `openai/gpt-5` with both `openai/gpt-5` and
 `openrouter/openai/gpt-5` present, the former ranks first.
- AC4: A candidate whose model id contains `/` is still reachable by typing its
 bare id.
- AC5: Clearing the query restores the full candidate list in the default order
 (output budget descending).
- AC6: Escape cancels without changing the persisted selection.
- AC7: Where the host offers no searchable picker, the command degrades to a
 two-level provider-then-model drill-down that reaches every candidate in at
 most two selections.
- AC8: Each candidate shows its context window and output budget.
- AC9: Tab completion offers subcommands for a bare prefix and models for a
 query, in the same order as the picker.

Source: user report. Search semantics mirror
`packages/coding-agent/src/modes/interactive/model-search.ts`
(`getModelSelectorSearchText`) and the selection-reset behaviour of
`packages/coding-agent/src/modes/interactive/components/model-selector.ts`
(qi regression `7209`).

## R-SUMMODEL-004: Resolution precedence is deterministic and inspectable

Priority: must

Statement: The extension's own selection resolves in this order: in-session
selection, then `QI_COMPACT_MODEL`, then persisted state. When no extension
selection resolves, qi's built-in `compactionModel` setting is effective; with
neither, compaction uses the session model. `/compact-model status` reports the
extension selection, its source, qi's setting, and the effective winner.

Acceptance criteria:

- A session selection overrides both the environment variable and persisted
 state.
- The environment variable overrides persisted state.
- With no extension selection, qi's `compactionModel` setting is effective.
- With neither argument, `/compact-model status` says so and compaction uses the
 session model.

Source: design; amended by ADR 0005.

## R-SUMMODEL-005: Persistence is extension-owned and total

Priority: must

Statement: The selection is stored in an extension-owned, versioned file under
the agent directory. Reading it never throws; a missing, unreadable, malformed,
unknown-version, or wrongly-typed document is treated as "no selection". Writes
are atomic.

Acceptance criteria:

- Removing or corrupting the state file does not prevent compaction.
- An interrupted write cannot leave a partially written state file.
- No qi settings key is added or read for this purpose.

Source: design.

## R-SUMMODEL-006: Summarisation delegates to the host

Priority: must

Statement: The hook calls the host's exported `compact()` with the selected
model rather than reimplementing summarisation.

Acceptance criteria:

- The extension contains no chunking, budget-clamping, or retry logic.
- `compact()` receives the hook's `preparation` object and abort signal
  unchanged.

Source: ADR 0001.

## R-SUMMODEL-007: A truncated summary is never persisted

Priority: must

Statement: The host's refusal to persist a length-truncated summary is not
weakened. The extension never fabricates a summary when the host call fails.
When qi's `compactionModel` (`hostRef`) is itself the adapter model or a
capability-blocked ref, "fall back" means one `compact()` call with the session
model and the unmutated preparation, still under the host's truncation guard;
it never means handing the request back to the broken `hostRef` unadapted.

Acceptance criteria:

- A length-truncated host response results in no compaction entry being written
  by the extension.
- The extension's own failure path returns no `compaction` value.

Source: qi `7048-compaction-truncated-summary` regression contract.

## R-SUMMODEL-008: Failure falls back silently to the built-in path

Priority: must

Statement: Any failure while resolving a model, resolving auth, or calling the
host emits at most one warning and returns `undefined`, so built-in compaction
runs. If `hostRef` is a ScaleDown or capability-blocked ref, the hook instead
runs one fallback `compact()` with `ctx.model` (R-SUMMODEL-035); returning
`undefined` would make qi call the same broken model unadapted. A fallback
failure is swallowed after that one warning. The hook never throws.

Acceptance criteria:

- An unavailable persisted model, missing auth, or provider error produces a
  warning, not an error banner, and no `session_compact_failed` event.
- No code path in the hook propagates an exception to the host.

Source: qi `R-COMPACTION-009`.

## R-SUMMODEL-009: Aborts are not failures

Priority: must

Statement: If the compaction signal is aborted before or during the host call,
the hook returns silently without notifying.

Acceptance criteria:

- An already-aborted signal produces no notification and no host call.
- An abort during the host call produces no notification.

Source: qi `R-COMPACTION-009`.

## R-SUMMODEL-010: No selection means no behavioural change

Priority: must

Statement: With no selection configured, the extension has no effect on
compaction.

Acceptance criteria:

- The hook returns `undefined` before calling the host.
- No notification is emitted.

Source: design.

## R-SUMMODEL-011: Summariser budget settings are forwarded

Priority: should

Statement: The user's existing `compaction.summaryMaxTokens` and
`compaction.summaryThinking` values are forwarded to the host call so selecting
a summariser model does not silently change the summary budget or thinking
level.

Acceptance criteria:

- A configured `summaryMaxTokens` reaches `compact()`.
- A configured `summaryThinking` reaches `compact()`.

Source: design.

## R-SUMMODEL-012: Non-interactive override

Priority: should

Statement: `QI_COMPACT_MODEL` selects the summariser model for headless runs.

Acceptance criteria:

- `QI_COMPACT_MODEL=<provider>/<modelId>` is honoured in print and JSON modes.
- A bare `<modelId>` resolves against the registry.

Source: design.

## R-SUMMODEL-013: The extension factory never breaks loading

Priority: must

Statement: Registering the command and handlers must not throw during
extension loading, so a load failure cannot discard the extension's
registrations.

Acceptance criteria:

- `discoverAndLoadExtensions` loads the package with zero errors and reports the
  `compact-model` command plus the `session_start` and `session_before_compact`
  handlers.

Source: qi extension loader contract.

## R-SUMMODEL-014: Search parity is derived, not duplicated

Priority: should

Statement: The extension's model search text construction is byte-identical in
behaviour to qi's selector search, and the source of truth for that
construction is named in a code comment so drift is visible.

Rationale: `packages/coding-agent/src/modes/interactive/model-search.ts` is not
an exported surface, so the two pure functions are mirrored locally. A mirror
without a named source of truth silently drifts.

Acceptance criteria:

- AC1: `src/search.ts` carries a comment naming `model-search.ts` and both
 function names.
- AC2: A test asserts our search text equals the expected string for a fixture
 model, so any change to the format fails loudly.
- AC3: If the host later exports the function, the local mirror is replaced and
 this requirement is marked superseded.

Source: design.
## R-SUMMODEL-015: The TUI picker is the host's model selector

Priority: must

Statement: In TUI mode, `/compact-model` renders the host's own
`ModelSelectorComponent` - the component `/model` and the settings model
submenus render - rather than an extension-drawn picker.

Acceptance criteria:

- AC1: The rendered component is an instance of the host's
 `ModelSelectorComponent`; the extension does not reproduce its chrome.
- AC2: The selector is opened with `skipHeaderWrite` set, so choosing a
 summariser never rewrites the session model header.
- AC3: `/compact-model <query>` pre-fills the selector's search input, matching
 `/model <query>`.
- AC4: The selector is opened with an empty scoped-model list.
- AC5: When the host cannot supply the selector (no custom-component slot, no
 reachable `ModelRuntime`, or a non-TUI mode), the command degrades to the
 extension's own searchable picker and then to the two-level drill-down, in that
 order.

Source: user report - the custom picker did not look like qi's `/model`.


## R-SUMMODEL-016: Reconcile the two compaction-model arguments

Status note: superseded in part by ADR-0010. The abstain-on-equality rule and dual-argument framing are replaced by R-SUMMODEL-030 and R-SUMMODEL-032; this requirement is kept for history.

Priority: must

Statement: The extension resolves both its own selection and qi's built-in
`compactionModel` setting before compacting. If the resolved extension
selection equals qi's setting, the extension abstains so the host performs
compaction unchanged. If they differ, the extension uses its selection and
records that it overrides qi. If the extension has no resolvable selection, it
abstains and qi's setting is effective.

Acceptance criteria:

- AC1: Equal arguments - including a provider-qualified extension selection and
 a bare host model id - cause no `compact()` call and no notification.
- AC2: Differing arguments call `compact()` once with the extension model.
- AC3: With only qi's setting present, the hook returns `undefined` silently.
- AC4: An unresolvable persisted ref does not override a present host setting;
 the host setting is reported.
- AC5: Only `src/host-setting.ts` interprets the host setting's object shape.

Source: ADR 0005.

## R-SUMMODEL-017: At most one override advisory per session

Status note: superseded in part by ADR-0010. The one-advisory rule survives, but it now applies to an env override or a volatile fallback (R-SUMMODEL-033), not to a persisted extension selection.

Priority: must

Statement: When the extension overrides a different qi `compactionModel`, it
emits one advisory naming the effective model, the source, and
`/compact-model host`. Repeated automatic compactions in the same session do not
repeat the advisory.

Acceptance criteria:

- AC1: The first override emits exactly one notification.
- AC2: A second `session_before_compact` in the same session emits none.
- AC3: The advisory tells the user how to defer to qi.

Source: ADR 0005.

## R-SUMMODEL-018: Status reports both arguments and the winner

Status note: superseded in part by ADR-0010. `status` now reports one persisted argument (R-SUMMODEL-030); `host` clears the qi setting instead of a second extension selection.

Priority: must

Statement: `/compact-model status` reports the extension selection and its
source, qi's compaction model, and the effective winner. `/compact-model host`
clears both selections and reports what qi will use. `/compact-model test`
probes the effective model and names which argument supplied it.

Acceptance criteria:

- AC1: With both arguments present, `status` includes both refs and says whether
 the extension overrides qi or defers to it.
- AC2: With no extension selection and no host setting, `status` says
 `session model (qi built-in)`.
- AC3: `host` clears the persisted state and the in-session selection.
- AC4: `test` resolves the host ref when it is the only effective argument.

Source: ADR 0005.

## R-SUMMODEL-019: Single-flight compaction

Priority: must

Statement: At most one extension-initiated host `compact()` call is in flight per
session. A concurrent hook invocation whose preparation matches the in-flight
one awaits the same result and returns it; it never issues a second host call. A
concurrent invocation with a different preparation waits for the current flight
to settle before starting its own, so summarisation calls are serialised rather
than run in parallel.

Rationale: a context-threshold compaction and a manual `/compact` can both fire
`session_before_compact` while the first summary is still running. Two large
parallel summary requests overload the provider endpoint, which answers with
`error code: 504`, and both compactions fail. Serialising the extension's own
calls removes the duplicate load without retrying or reimplementing
summarisation.

Acceptance criteria:

- Two concurrent invocations with the same preparation produce exactly one
 `compact()` call and both receive the same result.
- Invocations with different preparations call `compact()` strictly
 sequentially, never concurrently.
- A failed flight clears the in-flight state, so the next invocation starts a
 fresh flight.
- An aborted duplicate returns silently with no host call.

Source: ADR 0006.

## R-SUMMODEL-020: Duplicate-request feedback

Priority: must

Statement: The first coalesced duplicate of a running compaction emits exactly
one info notification saying that compaction is already in progress and its
result will be reused. Further duplicates while the same flight is active emit
nothing. A later burst, after the flight has settled, notifies once again.

Acceptance criteria:

- Three concurrent duplicates of one flight produce one info notification.
- A new burst after the flight settles produces another single notification.

Source: ADR 0006.

## R-SUMMODEL-021: Transient-failure messaging

Priority: should

Statement: When the host call fails with a transient provider error (HTTP
502/503/504, timeout, connection reset), the single fallback warning names it as
a provider timeout, states that qi's built-in compaction takes over, and
suggests `/compact-model test` or a faster model. It also reports the failed
span (message count, `tokensBefore`, and the gateway chunk window when shaped),
plus, when no summary has ever been persisted, the recovery recipe (compact
once with a large-context non-ScaleDown model, then switch back). The return
value stays `undefined`, exactly as in R-SUMMODEL-008.

Acceptance criteria:

- A `504` host failure emits one warning containing `504` and the built-in
 fallback, and returns `undefined`.
- The warning includes the span size and shaped chunk window, and includes the
 recovery sentence only when `previousSummary` is absent.
- Non-transient failures keep the existing generic warning wording.

Source: ADR 0006.

## R-SUMMODEL-022: Proactive threshold compaction

Priority: must

Statement: When an extension summariser selection is effective, the extension
watches context usage at the end of each turn. Once usage reaches the configured
threshold (default 0.75 of the context window), it requests one background
compaction through the host's extension-callable trigger and notifies the user
once. Further triggers wait until usage grows by another 5 percentage points.
The feature is completely inert when no extension selection resolves, when the
extension defers to qi's `compactionModel`, when the summariser is
capability-blocked, or when `QI_COMPACT_THRESHOLD=off`.

Rationale: the host's own threshold compaction fires at
`compaction.thresholdRatio` (default 0.8) and only *starts* background work at
the turn boundary. Starting earlier leaves room for the summary to be ready
before the hard overflow limit.

Acceptance criteria:

- AC1: `resolveThreshold` returns 0.75 by default, clamps finite values into
  `[0.5, 0.95]`, ignores non-numeric input, and returns `off` for
  `QI_COMPACT_THRESHOLD=off`.
- AC2: The trigger fires once when ratio crosses the threshold and not again
  until usage grows another 5 points.
- AC3: No selection, host deferral, a capability-blocked summariser, or `off`
  produce zero notifications and zero compaction requests.
- AC4: The notification names the usage percentage and the effective summariser
  ref.

Source: ADR 0008.

## R-SUMMODEL-023: Turn gate during a summariser flight

Priority: must

Statement: When a summariser flight is active, the next turn must not race past
the context limit while the summary is being produced. On the host's awaited
pre-turn event the extension waits for the active flight to settle (or for its
owner to abort) before returning. The wait is bounded: waiting for a flight to
*appear* after a proactive request is capped, and an aborted owner releases
every waiter (R-SUMMODEL-025).

Acceptance criteria:

- AC1: With an active flight, the pre-turn handler resolves only after the
  flight settles.
- AC2: An owner abort releases the gate without throwing.
- AC3: With no flight, the handler returns immediately.
- AC4: The gate never blocks a turn indefinitely waiting for a proactive
  summariser call to start.

Source: ADR 0008.

## R-SUMMODEL-024: Capability abstention for tool-incompatible summarisers

Priority: must

Statement: A 4xx response that rejects tool calls or tool messages is a
permanent configuration error, not a transient failure. The extension records
the summariser ref as capability-blocked for the session, emits exactly one
actionable warning naming the ref, the provider, the fallback, and how to pick
a tool-capable model, and returns `undefined` so qi's built-in compaction
recovers. Later invocations abstain silently without issuing a host call.
Explicitly re-selecting the model clears its block. Aborts stay silent and
transient failures keep R-SUMMODEL-021 wording. If qi's own `compactionModel` is
the blocked ref, one additional advisory explains that overflow recovery will
keep failing until that setting changes; the extension never writes qi settings
(ADR-0005).

Acceptance criteria:

- AC1: A ScaleDown-style `400 Tool calls and tool messages are not supported`
  produces one warning and blocks the ref.
- AC2: The next invocation makes no host call and emits no notification.
- AC3: `/compact-model <ref>` unblocks that ref.
- AC4: A 504 does not block the ref.
- AC5: The no-selection path is unchanged.

Source: ADR 0008.

## R-SUMMODEL-025: Recoverable flight lifecycle

Priority: must

Statement: A compaction flight must never poison later compactions. Waiters
release as soon as the owner aborts, flights with the `default` fallback key or
a different `kind` serialise instead of reusing a result, and a flight whose
owner was aborted but which never settles is dropped after a bounded grace so
the next `/compact` issues a fresh host call. Every path after flight creation
settles the flight and clears the session reference.

Acceptance criteria:

- AC1: An aborted owner releases a coalesced waiter silently with `undefined`.
- AC2: The next invocation after a dead flight calls `compact()` again.
- AC3: Identical entry lists with different kinds serialise.
- AC4: `default`-key flights serialise.
- AC5: Pre-call failures never leave `session.flight` set.

Source: ADR 0008.

## R-SUMMODEL-026: Capability-limited provider adapters

Priority: must

Statement: A provider documented as unable to accept a general chat transcript
may be used through an adapter that shapes the request around the host's
`compact()` call. For ScaleDown this means removing tool roles, clamping the
output budget, and stripping unsupported sampling parameters. The adapter is
formatting plus validation; the host still owns summarisation, chunking,
file-op tracking, and the persistence guard.

Shaping is route-aware. The DIRECT route flattens the whole preparation into one
plain-text user message, because its JSON envelope carries an inner
`finish_reason` that must cover the entire summary. The GATEWAY route returns
plain text (R-SUMMODEL-027), so the single-message rule buys nothing there;
instead each message keeps its boundary (tool calls/results rendered as text) so
the host's chunker and split-and-retry engage, and the host is handed a shaped
`contextWindow` (default 200000, `QI_SCALEDOWN_CHUNK_TOKENS` override, clamped
to [16000, registry window]) so chunk sizes stay gateway-friendly. The extension
still never chunks, retries, or calls a provider itself.

Output budget is route-aware. The direct ScaleDown API
(`api.scaledown.ai`) hard-caps `max_tokens` at 1000. Gateway routes
(OpenRouter/Kilo) advertise a larger limit (4000 at the time of writing) and
accept only `max_tokens`; the registry-advertised budget is the upper bound on
those routes and is never raised by this extension.

Acceptance criteria:

- AC1: With a ScaleDown model selected, the preparation passed to `compact()`
 contains no `tool`- or `toolResult`-role message.
- AC1a: On the direct route it is a single user message holding the flattened
 transcript.
- AC1b: On the gateway route message count and order are preserved (minus
 system/empty messages) and the shaped `contextWindow` is <= the registry
 window.
- AC2: For the direct route, `max_tokens` reaching the provider is <= 1000 and
 the forwarded `summaryMaxTokens` is <= 1000.
- AC3: For a gateway route with registry `maxTokens` 4000, 4000 is forwarded
 (not clamped to 1000); a higher advertised value is passed through unchanged.
- AC4: Non-adapter models' `compact()` arguments are unchanged (pinned by a
 test).
- AC5: An empty flattened transcript causes no host call and no notification.
- AC6: The gateway chunk target defaults to 48000 input tokens, honours a
 finite `QI_SCALEDOWN_CHUNK_TOKENS`, clamps to at least 16000 and to the
 host's own ceiling, and falls back to the default for malformed values. The
 shaped window is derived from the host's `floor(window * 0.4)` chunk formula,
 never raises the registry window, and `event.preparation` is not mutated.
- AC7: A gateway message estimated above half the chunk target is split on
 newline boundaries into sequential `[part i/n]` user messages, so no single
 message can form an unsplittable chunk.

Source: ADR 0009.

## R-SUMMODEL-027: ScaleDown response unwrapping

Priority: must

Statement: ScaleDown's direct API returns a JSON string in
`choices[0].message.content` carrying `{summary, finish_reason, notice, ...}`.
The OpenRouter/Kilo gateway normalises that envelope away and returns the
summary as plain markdown (verified live 2026-12-06). The persisted summary is
the parsed `summary` string on the direct route, or the trimmed plain text on
the gateway route (plus any host-appended file-operation block), never the raw
envelope. Malformed content fails closed: one warning and no compaction, so
R-SUMMODEL-007 still holds. On the gateway, truncation is decided by the host
from the outer finish reason, which it rejects before returning a result.

Acceptance criteria:

- AC1: A documented example envelope yields exactly its `summary` value.
- AC1b: A gateway plain-text summary is persisted verbatim; a direct-route
 non-JSON body still fails closed.
- AC2: The host-appended `<read-files>`/`<modified-files>` suffix is preserved
 after unwrapping.
- AC3: Non-JSON, `{}`, `{summary: ""}`, and `{summary: 42}` each produce one
 warning and `undefined`.

Source: ADR 0009.

## R-SUMMODEL-028: Inner truncation is truncation

Priority: must

Statement: ScaleDown can report `finish_reason: "length"` inside its JSON
envelope while the outer chat-completion `finish_reason` is `"stop"`. The
extension treats the inner value as authoritative on every route and refuses to
return the compaction, because the host's outer guard cannot see it.

Acceptance criteria:

- AC1: Outer `"stop"` plus inner `"length"` returns `undefined` and emits one
 warning naming the cap.
- AC2: No compaction entry is persisted.
- AC3: The same rejection applies on direct and gateway routes regardless of the
 advertised budget.

Source: ADR 0009.

## R-SUMMODEL-029: ScaleDown error mapping

Priority: should

Statement: ScaleDown status codes map to one actionable warning each: 402
(insufficient credits) to a billing class, 400 "no input text" and 422
(malformed body) to a request class, 500/504 to the existing transient class
(R-SUMMODEL-021). Every path returns `undefined`.

Acceptance criteria:

- AC1: 402 produces one credits warning and no compaction.
- AC2: 422 produces one malformed-request warning.
- AC3: 500/504 keeps the transient wording from R-SUMMODEL-021.
- AC4: An empty flatten result is prevented before the call, so the 400 "no
 input text" path is unreachable in normal operation.

Source: ADR 0009.

## R-SUMMODEL-030: qi's `compactionModel` is the single source of truth

Priority: must

Statement: `/compact-model <ref>` validates the model against the registry and
writes qi's `compactionModel` setting through the documented `SettingsManager`
API. `/compact-model host`, `clear`, and `reset` clear that setting.
`/compact-model status` reports exactly one persisted argument (the qi setting),
the transient `QI_COMPACT_MODEL` override, any volatile fallback, and the
effective winner. The extension never persists its own `selection` again.

Acceptance criteria:

- AC1: A successful selection calls `setCompactionModel({ provider, modelId })`
 exactly once and reports that it applies to all sessions.
- AC2: A failed settings write (thrown error or `drainErrors()` content) leaves
 `session.selection` as a volatile fallback, emits exactly one warning, and
 writes nothing to the state file.
- AC3: Clearing calls `setCompactionModel(undefined)` and reports the resulting
 effective model.
- AC4: `status` never presents two persisted refs as competing arguments.
- AC5: No state-file `selection` is written on any command path.

Source: ADR 0010.

## R-SUMMODEL-031: v3 -> v4 import migration

Priority: must

Statement: A v3 state file with a selection is imported into qi's
`compactionModel` setting exactly once, lazily on load and through the
merge-gated script. An existing qi setting always wins and is never overwritten.
The original bytes are kept as `state.json.v3.bak`.

Acceptance criteria:

- AC1: v3 selection plus absent qi setting imports the selection, then writes a
 v4 file with `selection: null`.
- AC2: v3 selection plus present qi setting leaves the setting untouched,
 discards the extension selection, and notifies once.
- AC3: `.v3.bak` is byte-identical to the pre-migration file.
- AC4: Re-running on v4 reports `already-v4` without rewriting.
- AC5: A settings-write failure leaves the v3 file untouched, reports the
 problem, and retries on the next load.
- AC6: `proactiveThreshold` is carried over unchanged; corrupt documents are
 quarantined as before.
- AC7: The real migration is only run from the main checkout after merge.

Source: ADR 0010.

## R-SUMMODEL-032: Interception rule

Priority: must

Statement: The extension intercepts compaction only when a volatile fallback or
`QI_COMPACT_MODEL` resolves, or when qi's `compactionModel` resolves to a
ScaleDown adapter model. Every other case abstains so the host owns compaction.

Acceptance criteria:

- AC1: qi setting = ScaleDown model, no extension selection => `compact()` is
 called once with the shaped preparation.
- AC2: qi setting = non-adapter model => zero extension `compact()` calls.
- AC3: No setting, no env, no fallback => zero extension `compact()` calls.
- AC4: A capability-blocked ref in the qi setting produces one advisory and then
 abstains.

Source: ADR 0010, ADR 0009.

## R-SUMMODEL-033: Effective precedence

Priority: must

Statement: The effective summariser is the first resolvable of: volatile
write-failure fallback, `QI_COMPACT_MODEL`, qi's `compactionModel` (only when it
is a ScaleDown adapter model), then the session model (host-owned).

Acceptance criteria:

- AC1: Table-driven tests pin every ordering pair.
- AC2: An unresolvable higher-priority attempt falls through to the next one.
- AC3: A non-adapter qi setting never causes interception, even when it is
 unresolvable.

Source: ADR 0010.

## R-SUMMODEL-034: Gateway chunk-safe shaping

Priority: must

Statement: On the ScaleDown gateway route, the adapter preserves message
boundaries and order, renders tool calls and tool results as plain text, and
splits oversized messages so the host's chunker, sequential folding, and
split-and-retry always apply. It shapes the model's `contextWindow` so the
host's chunk budget equals the 48000-token target (override
`QI_SCALEDOWN_CHUNK_TOKENS`). It never mutates the host preparation and never
chunks or retries itself.

Acceptance criteria:

- AC1: A 250000-character `toolResult` becomes at least three `[part i/n]`
 user messages, each within the segment limit, with all lines preserved.
- AC2: Zero `tool`/`toolResult` roles and zero `toolCall` blocks reach
 `compact()`; message order is preserved for normal messages.
- AC3: Default 48000 target yields `contextWindow` 120000 on a 1M model; an
 `80000` override yields 200000; `1000` clamps to 16000; malformed values fall
 back to the default; the registry window is never raised.
- AC4: The input `preparation` and its arrays are unchanged after shaping.

Source: ADR-0011.

## R-SUMMODEL-035: Direct-route guard and session-model fallback

Priority: must

Statement: `/compact-model` never writes a direct-route ScaleDown ref
(`api.scaledown.ai`) to qi's settings, because qi always streams and ScaleDown
direct rejects streaming (W-40). Candidate rows and `status` surface the
limitation, and proactive compaction is inert for such a ref. When the effective
adapter call fails, or a blocked `hostRef` is encountered, the hook runs one
fallback `compact()` with the session model and the unmutated preparation when
that model is distinct, non-ScaleDown, non-blocked, and authenticated.

Acceptance criteria:

- AC1: Selecting `scaledown-direct/summarize` warns, names the OpenRouter
 route, and does not change settings.
- AC2: A gateway `504` with a healthy session model emits one warning with the
 span diagnostics and the session-model name, then returns the fallback
 compaction.
- AC3: A second failed compaction in the same session emits no duplicate
 warning and still falls back.
- AC4: Aborts produce no notification, no fallback call, and no result.
- AC5: With no session model, a ScaleDown or blocked `hostRef`, or a fallback
 auth failure, the hook returns `undefined` without throwing.

Source: ADR-0011.

## R-SUMMODEL-036: Abort terminates the intercepted host run

Priority: must

Statement: Whenever `session_before_compact` observes an abort - the event
signal is already aborted, or a caught error classifies as `abort` including
wrapped/cause-chained fetch aborts - the extension returns `{ cancel: true }`
so qi terminates the run as `Compaction cancelled` and reports it silently. It
never abstains (`undefined`) into a host fallback that would summarise with the
same dead signal, and never calls the session-model fallback with an aborted
signal. Non-abort failures keep their existing warnings and fallback, and
pre-call abstention remains `undefined`.

Acceptance criteria:

- AC1: An already-aborted entry signal returns `{ cancel: true }` without
 calling `compact()` or notifying.
- AC2: An adapter rejection of `Summarization failed: The operation was
 aborted.` returns `{ cancel: true }` with no warning, no capability block,
 and no retained flight.
- AC3: A transient adapter failure whose signal aborts before the fallback
 returns `{ cancel: true }` and does not call the fallback.
- AC4: A session-model fallback that itself rejects with an abort-shaped error
 returns `{ cancel: true }` silently.
- AC5: A coalesced waiter whose owner aborted but whose own signal is live
 drops the dead flight and issues a fresh call; a waiter whose own signal is
 aborted returns `{ cancel: true }`.
- AC6: A `504` with a live signal still returns `undefined` with one transient
 warning, and a ScaleDown `400` still returns `undefined` with one capability
 block.
- AC7: Abort-shaped and host typed-skip errors from proactive `ctx.compact`
 are silent, and an aborted watcher flight does not remain in `session.flight`.

Source: ADR-0012, R-SUMMODEL-009, R-SUMMODEL-025.

## R-SUMMODEL-037: Consume the direct ScaleDown route through a non-streaming transport

Priority: must

Statement: The extension performs ScaleDown's direct `summarize` request itself
through the `streamFn` argument of qi's `compact()`, because ScaleDown rejects
streaming and qi always streams. The request is
`POST https://api.scaledown.ai/v1/chat/completions` with `stream` absent,
`max_tokens` clamped to `[1, 4000]`, and auth from `SCALEDOWN_API_KEY` (or
`QI_SCALEDOWN_API_KEY`). No `temperature`, `top_p`, `document`, or
`document_mime_type` is sent. The synthesized assistant message maps the inner
envelope `finish_reason` to `stopReason`, so a `length` result still reaches the
host's truncation guard.

Acceptance criteria:

- AC1: The transport is reachable only through the extension; the host still
 owns chunking, folding, split-and-retry, truncation, and persistence.
- AC2: A transport response with `finish_reason: "length"` yields
 `stopReason: "length"` even when the outer reason is `"stop"`.
- AC3: A client timeout is reported as a `504`-class failure, never as an abort.
- AC4: `@bramburn/qi-ai` remains a type-only import; no runtime dependency is
 added.

Source: ADR-0013.

## R-SUMMODEL-038: Send exactly one user message per host chunk

Priority: must

Statement: Within one host chunk, every system, user, assistant, tool-call, and
tool-result message is joined into one text block and sent as exactly one
`user` message (plus the host system prompt as `system`). Tool roles are never
sent as `tool`/`toolResult`. This is required because ScaleDown uses only the
last user message as its `input` and silently drops earlier ones.

Acceptance criteria:

- AC1: A five-message chunk produces one `user` message containing every
 message's text, and no tool role appears in the request.
- AC2: The wire body contains no `stream`, `temperature`, `top_p`, `document`,
 or `document_mime_type` key.
- AC3: `max_tokens` is 4000 when the caller asks for more than 4000.

Source: ADR-0013 (X2 probe).

## R-SUMMODEL-039: Prefer the direct route when a ScaleDown key resolves

Priority: must

Statement: For an effective ScaleDown model, direct mode is ON when a key
resolves from `SCALEDOWN_API_KEY`, `QI_SCALEDOWN_API_KEY`, or the registry's
auth for a direct ScaleDown model, unless `QI_SCALEDOWN_DIRECT` is `0`,
`false`, `no`, or `off`. Direct mode overrides a gateway-shaped ref. With no key
or with the opt-out, the pre-ADR-0013 behaviour is preserved byte-for-byte:
the direct ref is blocked, `/compact-model` refuses it, and compaction recovers
with the session model.

Acceptance criteria:

- AC1: Non-ScaleDown models and keyless ScaleDown models report `off`.
- AC2: `QI_SCALEDOWN_DIRECT=off` restores the ADR-0011 blocked path, including
 the one-time selection refusal and status warning.
- AC3: A gateway ref with a resolving key uses the direct route and names it in
 status.

Source: ADR-0013.

## R-SUMMODEL-040: Advertise and enforce the documented 4000-token hard maximum

Priority: must

Statement: The direct and gateway budgets are 4000, the documented default and
maximum. The adapter never raises the registry's value and lowers anything above
4000. An inner `finish_reason: "length"` is never persisted and produces one
warning naming the 4000-token maximum, the advertised budget, and the fact that
no setting can raise it (with ScaleDown's contact for a higher limit).

Acceptance criteria:

- AC1: `resolveScaleDownBudget` returns 4000 for a direct model advertising
 8192, and 4000 when no budget is advertised.
- AC2: The inner-length warning says "documented 4000-token output maximum"
 and does not claim a 1000-token cap.
- AC3: Picker display and `summaryBudget` show 4000.

Source: ADR-0013, ADR-0009 addendum 3.

## R-SUMMODEL-041: Bound retries with a descending chunk ladder

Priority: must

Statement: A transient ScaleDown failure retries at the same chunk target, then
halves it, then uses the configured floor. The default ladder is
`[48000, 24000, 16000]`; `QI_SCALEDOWN_CHUNK_TOKENS` sets the start and
`QI_SCALEDOWN_CHUNK_FLOOR` the floor (clamped to `[4000, 48000]`). Each attempt
re-shapes the preparation and the model window from the original event, never
from a mutated copy. Non-transient errors stop the ladder immediately.

Acceptance criteria:

- AC1: `resolveChunkLadder(48000, 16000)` is `[48000, 24000, 16000]`; a ladder
 at or below the floor is a single rung; duplicates are removed.
- AC2: A 504 on all rungs calls `compact()` three times and then runs the
 session-model fallback once.
- AC3: A 429 retries the same rung once, then moves to the next rung.

Source: ADR-0013.

## R-SUMMODEL-042: Emit one concrete failure warning after ladder exhaustion

Priority: must

Statement: Only after every rung fails does the extension warn once. The warning
names each chunk target in order, each attempt's latency, the last error, the
host chunk budget and approximate request count, the route, and the
session-model fallback outcome. It also keeps ADR-0011's unsticking recipe when
the session has no persisted summary.

Acceptance criteria:

- AC1: The warning contains the target sequence (for example
 `48000 -> 24000 -> 16000`) and the span (`3 messages / 180000 tokens`).
- AC2: The warning names the route and the session-model fallback ref.
- AC3: No warning is emitted for a success or an abort.

Source: ADR-0013, ADR-0011.

## R-SUMMODEL-043: Report and probe the direct route from `/compact-model`

Priority: must

Statement: `/compact-model status` prints the direct route, the model id, the
chunk target, the per-request timeout, the 4000 hard cap, and the auth variable
when direct mode is active. `/compact-model test` performs the free
`GET /v1/models` check, then one tiny non-streaming `summarize` probe, and
reports status, latency, input tokens, whether the envelope parsed, and whether
the requested structure survived. Neither command persists anything.

Acceptance criteria:

- AC1: Status contains `ScaleDown route: direct`, `model summarize-1`, and
 `output cap 4000`.
- AC2: The test issues exactly two requests (models then chat) and mentions
 `envelope parsed` and whether the structured format was preserved.
- AC3: A non-ScaleDown model's existing test path is unchanged.

Source: ADR-0013.

## R-SUMMODEL-044: Warn that the gateway can silently drop earlier segments

Priority: must

Statement: When a gateway ScaleDown ref is effective and direct mode is off,
`/compact-model status` warns that ScaleDown reads only the last user message
and that earlier host segments can be dropped, and names `SCALEDOWN_API_KEY` as
the lossless remedy. Selecting any ScaleDown ref with direct mode active states
that the direct route works only through this extension's non-streaming adapter,
because qi's built-in compaction does not run it.

Acceptance criteria:

- AC1: The gateway warning appears in status and disappears when direct mode is
 active.
- AC2: The selection confirmation names the adapter's exclusivity.
- AC3: The direct ref can be persisted when direct mode is active.

Source: ADR-0013.
