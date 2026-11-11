# Changelog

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