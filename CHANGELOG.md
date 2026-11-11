# Changelog

## [Unreleased]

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