# qi-compact-summariser

A [qi](https://github.com/bramburn/qi) extension that summarises compaction
context with a model of your choice instead of the model the conversation is
running on.

```
qi install https://github.com/bramburn/qi-compact-summariser
```

Then, inside qi:

```
/compact-model
```

## The problem

Compaction summarises the conversation with the active session model. The
summariser's output budget is:

```
maxTokens = min(
  max(floor(0.8 * reserveTokens), 16000),
  model.maxTokens,
  compaction.summaryMaxTokens ?? 16384
)
```

`model.maxTokens` is often the binding term. When a model's output cap is small,
the summary hits it, qi sees `stopReason === "length"`, and the summary is
refused:

```
Compaction failed: Summarization failed: generation hit the token cap and the summary is incomplete
```

The refusal is correct - a truncated summary must never become a session
checkpoint - but it leaves the session with no way to compact and no way to
continue.

Selecting a model with a larger output budget for the summary call fixes it,
without changing the model the conversation runs on.

## Relationship to qi's built-in `compactionModel` setting

Recent qi builds already ship a `compactionModel` setting, configured from
`/settings` -> **Compaction model**. If you are on one of those builds and the
settings submenu is enough, use it and skip this extension.

This extension adds, for releases where that setting is absent or awkward:

| Capability | Built-in `compactionModel` | This extension |
| --- | --- | --- |
| Pick a summariser model | `/settings` submenu | `/compact-model` slash command |
| Live filtering while typing | via the settings-driven picker | searchable picker + `/compact-model <query>` + tab completion |
| Inspect the effective selection and source | no | `/compact-model status` |
| Send one probe request | no | `/compact-model test` |
| Non-interactive override | no | `QI_COMPACT_MODEL` env var |
| Where the selection is stored | qi `settings.json` | extension-owned state file |

Both can be present at once. This extension only intercepts summarisation when
it has a selection of its own; otherwise it returns immediately and the host
path runs unchanged.

## Usage

```
/compact-model                 open the picker (largest output budget first)
/compact-model <query>         fuzzy match; a unique hit is selected directly
/compact-model status          effective selection, its source, and the budget
/compact-model list            browse candidates
/compact-model clear           fall back to the session model
/compact-model test            one tiny request through the selected model
```

Candidates come from qi's model registry, so built-in catalog models, entries
added to `~/.qi/agent/models.json`, and models registered by other extensions
are all selectable. Each entry shows `ctx` (context window) and `out` (output
budget - the number that decides whether a summary truncates).

Selecting a model whose output budget does not exceed the session model's is
allowed but warned about: it cannot fix a truncated summary.

### Finding a model

`/compact-model` opens a searchable picker. Type to filter; the list re-ranks
on every keystroke and the highlight jumps to the first match. Enter selects,
Escape cancels without changing the persisted selection. Backspace widens the
query; clearing it restores the full list ordered by output budget.

```
> /compact-model
 Compaction summariser model - 142 of 142 - query: (none) - type to filter, Esc to cancel
 → anthropic/claude-opus-4-8 — ctx 200k, out 32k [anthropic-messages]
   google/gemini-2.5-pro — ctx 1M, out 65k [google-generative-ai]
   ...

> openai/gpt-5
 Compaction summariser model - 2 of 142 - query: openai/gpt-5 - type to filter, Esc to cancel
 → openai/gpt-5 — ctx 400k, out 128k [openai-responses]
   openrouter/openai/gpt-5 — ctx 400k, out 128k [openai-completions]
```

Search ranking mirrors qi's `/model` selector: the source of truth is
`packages/coding-agent/src/modes/interactive/model-search.ts`, specifically
`getModelSelectorSearchText`. A provider-prefixed query such as `openai/gpt-5`
ranks the genuine model above proxy-provider ids such as
`openrouter/openai/gpt-5`. A bare id still reaches a model whose id contains a
slash.

Without a TUI, or if the host does not expose the custom-component slot, the
command falls back to a two-level provider-then-model picker over
`ctx.ui.select`. It reaches every candidate in at most two selections and pages
providers larger than one viewport.

### Resolution order

1. The selection made by `/compact-model` in this session.
2. `QI_COMPACT_MODEL=<provider>/<modelId>` (or a bare `<modelId>`).
3. The persisted selection in
   `<agentDir>/extensions/qi-compact-summariser/state.json`.
4. Nothing - compaction uses the session model, exactly as if the extension
   were not installed.

`<agentDir>` is qi's agent directory: `~/.qi/agent` by default, or
`$QI_CODING_AGENT_DIR` when set.

## Behaviour guarantees

- **Delegates, never reimplements.** The hook calls qi's exported `compact()`
  with a different model. Budget clamping, chunked map-reduce,
  split-and-retry on length failures, and the truncation guard all stay in the
  host, where they are tested.
- **A truncated summary is never persisted.** The host guard is untouched.
- **The hook never throws.** Any failure - model gone, auth missing, provider
  error, the truncation guard itself - emits one warning and returns, so
  compaction falls through to the session model. It never produces a
  `Compaction failed:` banner and never emits `session_compact_failed`.
- **Aborts are silent.** An aborted compaction returns without notifying.
- **No selection, no effect.** With nothing configured the hook returns
  `undefined` before doing any I/O beyond reading the state file.
- **No abandonware data.** State is extension-owned, versioned, and read
  totally: a missing, unreadable, malformed, or unknown-version file is treated
  as "no selection" rather than an error. Writes are atomic
  (temp file + rename).

## Settings that are forwarded

The hook forwards the user's existing summariser settings so changing the model
does not silently change the budget:

- `compaction.summaryMaxTokens` (default `16384`)
- `compaction.summaryThinking` (default `"off"`)

These are read from `<agentDir>/settings.json` and `<cwd>/.qi/settings.json`
(project overrides global), because qi does not expose its settings manager to
extensions. Only these two fields are read.

**Known limitation:** `replayPrefix` (the DeepSeek-harness prefix-replay
optimisation) is not reachable from an extension and is passed as `false`. If
you rely on `deepseekHarness.replayPrefixSummarisation`, prefer the built-in
`compactionModel` setting.

## Choosing a summariser model

Look for a large `maxTokens` first, then a large `contextWindow`, then a model
whose provider you already have auth for. `/compact-model status` shows the
effective budget so you can confirm the choice before relying on it.

`qi`'s `scripts/experiment-summariser.mjs` can A/B compare summariser configs
against a recorded session fixture; its config entries are
`{ name, baseUrl, model, apiKeyEnv, maxTokens?, thinking? }`.

## Install

Git URL (primary):

```
qi install https://github.com/bramburn/qi-compact-summariser
```

Local checkout, for development:

```
qi install ./qi-compact-summariser
```

npm, once a release is published and a trusted publisher is configured for the
package on npmjs.com:

```
qi install npm:@bramburn/qi-compact-summariser
```

Manual fallback:

```bash
cp -R qi-compact-summariser ~/.qi/agent/extensions/qi-compact-summariser
```

Extensions are not in qi's compatibility manifest, so `qi install` warns and
installs the latest revision. Remove with:

```
qi remove https://github.com/bramburn/qi-compact-summariser
```

The extension has no runtime dependencies. `@bramburn/qi-coding-agent`,
`@bramburn/qi-ai`, and `@bramburn/qi-tui` are `devDependencies` only: qi aliases
them at load time to the host's own copies, so nothing is duplicated into
`node_modules`.

## Requirements

- qi with the `session_before_compact` hook, `getArgumentCompletions`, and the
  compaction helpers exported from `@bramburn/qi-coding-agent`. Verified against
  `@bramburn/qi-coding-agent@0.85.2`.
- Bun. The extension uses Bun file APIs and has no Node fallback.

## Development

```bash
bun install
bun run check     # biome + tsc
bun run test      # vitest under Bun (the Bun global must be present)
```

Tests run under Bun rather than Node because the extension uses `Bun.file` /
`Bun.write`.

## Licence

MIT.