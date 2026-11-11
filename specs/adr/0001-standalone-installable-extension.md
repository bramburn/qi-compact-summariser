# ADR 0001: Ship summariser model selection as a standalone installable extension

Status: accepted

## Context

Compaction summarises with the active session model. The summariser output
budget is capped by `model.maxTokens`, so a model with a small output cap
produces a `stopReason === "length"` response. qi refuses to persist that
summary and compaction fails with
`Summarization failed: generation hit the token cap and the summary is
incomplete`. Raising `compaction.summaryMaxTokens` does not help: it is only a
ceiling, and `model.maxTokens` binds below it.

qi's core compaction functions already implement everything except model
selection: budget clamping, chunked map-reduce, split-and-retry on length
failures, the truncation guard, and file-operation tracking. They are exported
from `@bramburn/qi-coding-agent`. `session_before_compact` handlers may return
`{ compaction: CompactionResult }` to replace the built-in summary.

qi's `CONTRIBUTING.md` states that the core is deliberately minimal and that
features which do not belong in core should be extensions.

## Decision

Summariser model selection is delivered as a standalone, `qi install`-able
extension package in its own repository. It:

- intercepts `session_before_compact`;
- delegates to the host's exported `compact()` with the selected model and that
  model's own credentials;
- persists its selection in an extension-owned state file, not a qi settings
  key;
- adds no code to the qi monorepo.

## Consequences

- Zero core surface change and zero settings-schema migration.
- The truncation guard, chunker, and retry behaviour cannot drift, because
  there is only one implementation.
- The extension is decoupled from qi's release cycle and can be installed on
  releases that predate the built-in setting.
- Cost: a second place to look for model selection when the built-in
  `compactionModel` setting is also available. The README states the
  relationship explicitly and the extension is a no-op unless configured.
- Cost: `replayPrefix` is not reachable from an extension and is passed as
  `false`. Documented as a known limitation.

## Alternatives considered

- **Bundled example under `packages/coding-agent/examples/extensions/`** -
  loaded only with `-e`, not installable, and it would put the feature inside
  the monorepo the user explicitly wants kept out of it. Rejected.
- **New core settings key plus schema migration** - the built-in
  `compactionModel` setting already moved in that direction; adding a second key
  for the same concept duplicates state. Rejected.
- **Change the built-in default summariser** - changes behaviour for every
  user and cannot fix per-session budget mismatches. Rejected.
- **A `--summariser-model` CLI flag** - only helps headless invocations and
  still requires core changes. Rejected.
- **Copy the chunker into the extension** - creates a second implementation of
  the truncation guard, which is the exact class of bug being fixed. Rejected.

## Compliance

- No file under the qi monorepo is modified by this repository.
- The extension imports only documented exports of `@bramburn/qi-coding-agent`.
- The extension never persists a summary the host would reject.
- Removing the extension restores built-in compaction with no cleanup beyond
  deleting its own state file.