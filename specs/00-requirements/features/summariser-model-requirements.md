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

## R-SUMMODEL-003: Selection is discoverable and filterable

Priority: must

Statement: `/compact-model` opens a picker; `/compact-model <query>` filters
candidates with the same fuzzy semantics as qi's `/model` picker, and argument
completion offers the same candidates while typing.

Acceptance criteria:

- Typing `/compact-model` and a partial provider or model name narrows the list.
- Tab completion offers subcommands for a bare prefix and models for a query.
- Each candidate shows its context window and output budget.

Source: user requirement.

## R-SUMMODEL-004: Resolution precedence is deterministic and inspectable

Priority: must

Statement: The effective summariser model resolves in this order: in-session
selection, then `QI_COMPACT_MODEL`, then persisted state. `/compact-model status`
reports the effective selection and which source produced it.

Acceptance criteria:

- A session selection overrides both the environment variable and persisted
  state.
- The environment variable overrides persisted state.
- With no selection, `/compact-model status` says so and compaction uses the
  session model.

Source: design.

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

Acceptance criteria:

- A length-truncated host response results in no compaction entry being written
  by the extension.
- The extension's own failure path returns no `compaction` value.

Source: qi `7048-compaction-truncated-summary` regression contract.

## R-SUMMODEL-008: Failure falls back silently to the built-in path

Priority: must

Statement: Any failure while resolving a model, resolving auth, or calling the
host emits at most one warning and returns `undefined`, so built-in compaction
runs. The hook never throws.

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