# Changelog

## [Unreleased]

### Added

- `/compact-model` slash command with fuzzy argument completions for choosing the model used to summarise compaction context.
- `session_before_compact` hook that delegates to the host's exported `compact()` with the selected model, leaving budget clamping, chunked map-reduce, split-and-retry, and the truncation guard in the host.
- Selection resolution order: session override, then `QI_COMPACT_MODEL`, then the persisted state file.
- `/compact-model status`, `list`, `clear`, and `test` subcommands.
- Extension-owned, versioned selection state at `<agentDir>/extensions/qi-compact-summariser/state.json`, written atomically and read totally.
- Forwarding of `compaction.summaryMaxTokens` and `compaction.summaryThinking` so switching summariser model does not change the summariser budget or thinking level.