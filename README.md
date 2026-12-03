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
| Live filtering while typing | via the settings-driven picker | qi's own selector + `/compact-model <query>` + tab completion |
| Inspect the effective selection and source | no | `/compact-model status` |
| Send one probe request | no | `/compact-model test` |
| Non-interactive override | no | `QI_COMPACT_MODEL` env var |
| Where the selection is stored | qi `settings.json` | extension-owned state file |

Both can be present at once. The extension reconciles them instead of silently
overriding qi:

| Extension selection | qi `compactionModel` | What summarises |
| --- | --- | --- |
| set | absent | the extension selection |
| set | same model | qi - the extension abstains, preserving `replayPrefix` |
| set | different model | the extension selection, with one advisory per session |
| absent | set | qi's `compactionModel` |
| absent | absent | the session model |

Set one argument, not two. If you already use qi's setting, run
`/compact-model host` to clear this extension's selection and defer to it.

## Usage

```
/compact-model                 open qi's model selector
/compact-model <query>         fuzzy match; a unique hit is selected directly
/compact-model status both arguments, their sources, and the effective model
/compact-model list            browse candidates
/compact-model host defer to qi's built-in compaction model
/compact-model clear drop the extension selection
/compact-model test one tiny request through the effective model
```

Candidates come from qi's model registry, so built-in catalog models, entries
added to `~/.qi/agent/models.json`, and models registered by other extensions
are all selectable. The fallback pickers label each entry with `ctx` (context
window) and `out` (output budget - the number that decides whether a summary
truncates).

Selecting a model whose output budget does not exceed the session model's is
allowed but warned about: it cannot fix a truncated summary.

### Finding a model

`/compact-model` opens qi's own model selector: the same `ModelSelectorComponent`
that `/model`, the settings "New session model" submenu and the settings
"Compaction model" submenu render. Same chrome, same ranking, same search box,
and the same availability rule - it lists the models qi considers available.

```
> /compact-model
--------------------------------------------------------------
 Only showing models from configured providers. Use /login to add providers.

 > gpt

 > gpt-5 [openai] |
 Model Name: GPT-5
--------------------------------------------------------------
```

Type to filter, arrow keys to move, Enter to select, Escape to cancel without
changing the persisted selection. `/compact-model <query>` opens the same
selector with the query already typed, exactly like `/model <query>`.

The selector is opened with the host's `skipHeaderWrite` flag, so picking a
summariser never rewrites the session model, and with an empty scoped-model
list, so no session scoping is implied.

Fallbacks, used only when the host cannot supply its selector:

1. No model runtime reachable from `ctx.modelRegistry`: this extension's own
   searchable list (`src/picker.ts`). It ranks with the same
   `getModelSelectorSearchText` semantics and orders candidates by output budget.
2. No custom-component slot, or a non-TUI mode: a two-level provider-then-model
   drill-down over `ctx.ui.select`. It reaches every candidate in at most two
   selections and pages providers larger than one viewport.

Search ranking in the fallbacks and in tab completion mirrors qi's `/model`
selector: the source of truth is
`packages/coding-agent/src/modes/interactive/model-search.ts`, specifically
`getModelSelectorSearchText`. A provider-prefixed query such as `openai/gpt-5`
ranks the genuine model above proxy-provider ids such as
`openrouter/openai/gpt-5`. A bare id still reaches a model whose id contains a
slash.

### A model you expect is not listed

The selector lists what qi's registry holds, so a model qi excludes is invisible
here too. The common cause is a provider catalog filter: qi only imports
OpenRouter models whose `supported_parameters` include `tools`
(`packages/ai/scripts/openrouter-model-filter.ts`), because a session model has
to drive tools. Specialised models are dropped - `scaledown/summarize`
advertises only `max_tokens`, which makes it a good summariser and an unusable
coding model.

Add such a model to `~/.qi/agent/models.json` and it becomes selectable
everywhere, including here:

```json
{
  "providers": {
    "openrouter": {
      "models": [
        {
          "id": "scaledown/summarize",
          "name": "ScaleDown: Summarize",
          "api": "openai-completions",
          "baseUrl": "https://openrouter.ai/api/v1",
          "contextWindow": 1000000,
          "maxTokens": 4000,
          "reasoning": false,
          "input": ["text", "image"],
          "cost": { "input": 0.04, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

Built-in OpenRouter models are kept; custom ids are upserted alongside them.
`maxTokens` is the output budget, so set it from the provider's real limit - it
decides whether a summary truncates. Verify with `qi --list-models <query>`.

### Resolution order

1. The selection made by `/compact-model` in this session.
2. `QI_COMPACT_MODEL=<provider>/<modelId>` (or a bare `<modelId>`).
3. The persisted selection in
 `<agentDir>/extensions/qi-compact-summariser/state.json`.
4. qi's built-in `compactionModel` setting when the extension has no selection.
 If the extension selection equals it, the extension abstains so qi performs
 compaction with its own path.
5. Nothing - compaction uses the session model, exactly as if the extension
 were not installed.

`<agentDir>` is qi's agent directory: `~/.qi/agent` by default, or
`$QI_CODING_AGENT_DIR` when set.

## Using ScaleDown as the summariser

ScaleDown's `summarize` model is a cheap, purpose-built summariser. It is not a
general chat model: it accepts only `system` + a final `user` message, returns a
JSON envelope, and hard-caps its output. The extension ships a documented
adapter (ADR-0009) so selecting it no longer produces
`400: Tool calls and tool messages are not supported`.

### Routes and output budgets

| Route | baseUrl | Advertised output | Effective budget |
| --- | --- | --- | --- |
| Direct ScaleDown | `https://api.scaledown.ai/v1` | 1000 (hard cap) | 1000 |
| OpenRouter | `https://openrouter.ai/api/v1` | 4000 | 4000 (registry value) |

The registry's `maxTokens` is an upper bound: the adapter never raises it, and
only lowers it for the direct route's documented cap. A gateway's advertised
limit is not a guarantee, so the **inner `finish_reason` in ScaleDown's JSON
envelope** is always the authoritative truncation signal.

**Recommendation:** prefer the OpenRouter route for compaction. Its 4x budget
means richer summaries and fewer short truncations; you opt in by adding the
model with `maxTokens: 4000` as shown in "A model you expect is not listed".

### Setup

The model must be registered with qi, because qi's OpenRouter catalog drops
models that cannot drive tools (ADR-0001). Add it to
`~/.qi/agent/models.json` (OpenRouter example above) or configure a direct
ScaleDown provider pointing at `https://api.scaledown.ai/v1`. Auth uses the
host's normal credential flow (`x-api-key` or `Authorization: Bearer` both work
for ScaleDown), then select it:

```
/compact-model scaledown/summarize     # OpenRouter route, 4000 tokens
/compact-model test                    # plain probe + envelope check
```

### What the adapter does

- Flattens the transcript into one role-labelled user message. Tool calls and
  results become text; system messages are dropped. No chunking is added.
- Clamps the output budget route-aware and clears unsupported sampling
  parameters (ScaleDown accepts only `max_tokens`).
- Unwraps the JSON envelope and persists the parsed `summary` (plus the host's
  `<read-files>`/`<modified-files>` block), never the raw JSON.
- Refuses an inner `finish_reason: "length"` result even when the outer reason
  is `"stop"`, so a truncated summary is never persisted (R-SUMMODEL-007/028).

Because the request is flattened to one message, the host does not map-reduce
it: a very long transcript is either summarised in one call or fails with a
warning. That is deliberate - it guarantees exactly one envelope whose inner
truncation can be validated. For long sessions, prefer the OpenRouter route
(4000 tokens) or a big-budget model; the direct 1000-token route is best for
short sessions.

### Trade-off

On the direct route the summary is capped at 1000 tokens, noticeably terser than
a large-budget summariser. The cap is shown in the picker (`out 1k`) and the
probe reports the effective budget. ScaleDown offers a higher limit on request
(neal@scaledown.ai); the OpenRouter route already provides 4000.

### Error remedies

| Response | Meaning | What happens |
| --- | --- | --- |
| 400 "no input text" | Flattening produced nothing | Prevented before the call (silent abstain) |
| 402 | Insufficient credits | One warning; built-in compaction takes over |
| 422 | Malformed request body | One warning naming a compatibility problem |
| 500 / 504 | Inference unavailable / timeout | One transient warning (R-SUMMODEL-021) |
| Inner `finish_reason: "length"` | Summary hit the cap | One warning; the summary is **not** persisted |

## Persisted state

The selection survives process restarts in
`<agentDir>/extensions/qi-compact-summariser/state.json`. The file is a
versioned v3 document (`{ version: 3, selection, proactiveThreshold?,
updatedAt }`) written and read with `node:fs/promises`, so persistence behaves
identically under Bun and Node >= 22.19 (ADR-0007/0008).

- Writes are atomic: a sibling temp file is renamed over the target, so a crash
 never leaves a half-written state file.
- Reads are total: malformed JSON, an unknown version, or an invalid selection
 is moved aside as `state.json.corrupt-<timestamp>` and treated as "no
 selection". A broken file never blocks compaction.
- A v1 or v2 file is upgraded lazily on load. The original bytes are kept once
 in `state.json.v1.bak` / `state.json.v2.bak`; loading again never rewrites a
 v3 file. The v3 migration adds an optional `proactiveThreshold` (ADR-0008).
- `/compact-model` selections are written through before success is reported. If
 the write fails, the choice still applies to the current session and the
 warning says so.

To run the v1/v2 -> v3 migration explicitly after upgrading (safe to re-run):

```bash
bun run migrate-state
```

It reports `missing`, `already-v3`, `migrated`, or `quarantined`, and never
creates a file when none exists. The script is not shipped in the npm package;
lazy migration already covers normal use.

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
 as "no selection" rather than an error, and invalid documents are quarantined
 as `state.json.corrupt-<timestamp>`. Writes are atomic (temp file + rename).

## Concurrent compaction

A context-threshold compaction and a manual `/compact` can fire
`session_before_compact` while the first summary is still running. Running both
summarisation calls in parallel overloads the provider endpoint, which answers
`error code: 504`, and both compactions fail.

The extension now serialises its own compactions (R-SUMMODEL-019, ADR-0006):

- A duplicate invocation for the same preparation awaits the running summary
 and reuses it. `compact()` is called once.
- An invocation for a different preparation waits for the running one to
 settle, so two summary calls never run in parallel.
- The first duplicate of a burst shows one info notice: "Compaction already in
 progress - reusing the running summary instead of starting a second one."
 Further duplicates stay silent.
- A transient provider failure (HTTP 502/503/504, timeout, connection reset)
 emits one warning that names the timeout, says qi's built-in compaction takes
 over, and suggests `/compact-model test` or a faster model. The extension does
 not retry: the host's fallback path still runs, as before.

**Known limitation:** the guard only covers compactions this extension starts.
When it abstains - no selection, or a selection equal to qi's `compactionModel` -
the host owns compaction and the extension cannot observe or deduplicate
host-side calls. Fixing that case needs a qi-core change, which ADR 0001
forbids for this repository.

## Proactive threshold compaction

The host already starts a background compaction at its own
`compaction.thresholdRatio` (default 0.8). This extension can start earlier, so
the summary has time to be ready before the hard context limit
(R-SUMMODEL-022/023, ADR-0008):

- At the end of a turn, when an extension selection is effective and context
 usage reaches the threshold (default 0.75), the extension asks the host for one
 background compaction and shows: `Context at NN% - pausing to summarise with
 <ref> before the limit.`
- The next turn waits for that summary call to settle before proceeding, so a
 fast follow-up prompt cannot race past the limit mid-summary.
- The notice repeats only after usage grows another 5 percentage points.

Tuning:

- `QI_COMPACT_THRESHOLD=0.7` sets the threshold. Finite values are clamped to
 `[0.5, 0.95]`; `QI_COMPACT_THRESHOLD=off` disables proactive compaction
 entirely.
- The env var overrides a persisted `proactiveThreshold` in `state.json`. There
 is no slash command for it yet; use the env var.

Proactive compaction is completely inert when no extension selection resolves,
when you have deferred to qi (`/compact-model host`), when the summariser is
capability-blocked, or when it is off. In those cases qi's own threshold
compaction behaves exactly as if this extension were absent.

**Known limitations (ADR-0008):** the extension cannot change qi's own
`compaction.thresholdRatio`, cannot observe a background result the host
discards as stale, and cannot force the hot-swap earlier than the host's next
safe boundary. Waiting for a proactive summary to *start* is bounded, because
the host resolves auth before invoking the hook.

## Troubleshooting the compaction cascade

A real incident produced this sequence. Each line has a different cause and
remedy:

```
Error: error code: 504
Warning: Compaction failed: Turn prefix summarization failed: error code: 504
Response was truncated before completion.
Warning: Compaction failed: Summarization failed: The operation was aborted.
Error: Context overflow recovery failed: Summarization failed: 400:
  {"message":"Tool calls and tool messages are not supported", ... "provider_name":"ScaleDown"}
```

| Line | Cause | What to do |
| --- | --- | --- |
| `Turn prefix summarization failed: 504` | The host's own summarisation path (a split-turn preparation) timed out. The extension never intercepts this internal call (ADR-0001). | Retry; choose a faster summariser with `/compact-model test`; if it repeats, the provider is overloaded. |
| `Summarization failed: The operation was aborted.` | A compaction was superseded (overflow recovery or a newer request aborted the old one). `/compact` appeared to do nothing when later calls coalesced into the dead flight. | Upgrade: aborted owners now release every waiter and a dead flight is dropped after 250 ms, so the next `/compact` starts a fresh host call (R-SUMMODEL-025). |
| `400: Tool calls and tool messages are not supported` | The summariser cannot accept a coding transcript. This is a permanent model-choice error, not a timeout. | The extension now blocks that model for the session, warns once, and falls back to qi's built-in compaction. Pick a tool-capable model with `/compact-model`, or `/compact-model host`. |
| `Context overflow recovery failed: ... 400 ... ScaleDown` | qi's own `compactionModel` setting points at the same incompatible model, and host overflow recovery uses it independently of this extension. | Change it in qi: **Settings -> Compaction model** (the extension cannot write qi settings, ADR-0005). |
| Context grows to the limit and every automatic compaction fails | Nothing started a summary early enough. | Keep proactive compaction enabled (default 0.75) or lower `QI_COMPACT_THRESHOLD`; run `/compact-model status` to confirm which model is effective. |

Set `QI_COMPACT_DEBUG=1` to see flight lifecycle diagnostics on stderr:
flight created/coalesced/serialised/settled/aborted/dropped, keys and kinds,
error classes, and proactive ratios. No message content or credentials are
logged.

## Settings that are forwarded

The hook forwards the user's existing summariser settings so changing the model
does not silently change the budget:

- `compaction.summaryMaxTokens` (default `16384`)
- `compaction.summaryThinking` (default `"off"`)

These two fields are read from `<agentDir>/settings.json` and
`<cwd>/.qi/settings.json` (project overrides global). qi's `compactionModel` is
read separately through the exported `SettingsManager`, so the extension sees
the same merged value the host uses.

**Known limitation:** `replayPrefix` (the DeepSeek-harness prefix-replay
optimisation) is not reachable from an extension and is passed as `false` when
the extension performs compaction. It is preserved when the two arguments agree
or you run `/compact-model host`, because then the host handles compaction.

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
- Bun or Node >= 22.19. State persistence uses `node:fs/promises`, which both
 runtimes implement; qi itself runs on Bun.

## Development

```bash
bun install
bun run check     # biome + tsc
bun run test # vitest under Bun (host-importing suites need the qi packages)
```

Storage and migration do not depend on a host runtime, so they can also be run
under plain Node:

```bash
node node_modules/vitest/dist/cli.js --run test/storage.test.ts test/config-migration.test.ts
```

## Licence

MIT.