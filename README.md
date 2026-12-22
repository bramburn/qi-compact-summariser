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

qi's `compactionModel` setting is the single source of truth for the summariser
model (ADR-0010). `/compact-model` writes it through the documented
`SettingsManager` API; the extension no longer keeps its own persisted
selection. If you are on a qi build with the settings submenu, `/settings` ->
**Compaction model** and `/compact-model` edit the same key.

| Capability | Built-in `compactionModel` | This extension |
| --- | --- | --- |
| Pick a summariser model | `/settings` submenu | `/compact-model` slash command |
| Live filtering while typing | via the settings-driven picker | qi's own selector + `/compact-model <query>` + tab completion |
| Inspect the effective selection and source | no | `/compact-model status` |
| Send one probe request | no | `/compact-model test` |
| Non-interactive override | no | `QI_COMPACT_MODEL` env var |
| Where the selection is stored | qi `settings.json` (global) | same key, written with the documented API |
| ScaleDown request shaping | no | yes, the adapter intercepts (ADR-0009) |

Because the key is global, a selection applies to **every session on the
machine**, not just this project or this conversation. The success message says
so. qi caches settings per session, so a running session keeps the previous
value until `/reload` or a restart; new sessions use the new value immediately.

The extension only intercepts compaction in three cases: a session-only
fallback (after a failed settings write), a resolvable `QI_COMPACT_MODEL`
override, or a `compactionModel` that resolves to a ScaleDown adapter model.
Everything else is left to qi's built-in path, including its `replayPrefix`
optimisation and host credentials.

Set one argument, not two: there is no longer an extension selection to
reconcile. `/compact-model host` (or `clear`) clears the qi setting, so
compaction uses each session's own model.

## Usage

```
/compact-model                 open qi's model selector
/compact-model <query>         fuzzy match; a unique hit is selected directly
/compact-model status the persisted setting, env override, and effective model
/compact-model list            browse candidates
/compact-model host clear qi's compaction model (use the session model)
/compact-model clear alias for host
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
changing the persisted setting. `/compact-model <query>` opens the same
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

1. A session-only fallback: the model you picked when the qi settings write
 failed (never persisted; dies with the session).
2. `QI_COMPACT_MODEL=<provider>/<modelId>` (or a bare `<modelId>`).
3. qi's `compactionModel` setting, **but only when it resolves to a ScaleDown
 adapter model**; the adapter must shape the request (ADR-0009).
4. Nothing - compaction uses the session model through qi's built-in path,
 exactly as if the extension were not installed.

A non-adapter `compactionModel` is always host-owned, even when resolvable. A
different fallback or env override produces one advisory per session.

`<agentDir>` is qi's agent directory: `~/.qi/agent` by default, or
`$QI_CODING_AGENT_DIR` when set.

## Using ScaleDown as the summariser

ScaleDown's `summarize` model is a cheap, purpose-built summariser. It is not a
general chat model: it accepts only `system` + a final `user` message, and
hard-caps its output. The extension ships a documented adapter (ADR-0009) so
selecting it no longer produces
`400: Tool calls and tool messages are not supported`.

> **The direct route works via a non-streaming transport (ADR-0013).**
> ScaleDown's **direct** API rejects streaming
> (`400 Streaming is not supported for this model`), while qi always streams
> compaction. The extension registers a `streamSimple` transport for every
> direct-route ScaleDown provider and supplies it to `compact()` as `streamFn`:
> one non-streaming HTTP request, replayed to the host as synthetic stream
> events. Selection, `status`, `/compact-model test`, and proactive compaction
> all work on the direct route. If registration fails (for example the provider
> has no auth), that provider keeps the old behaviour: selection is refused,
> `status` warns, and compaction recovers with the session model.

### Routes and output budgets

| Route | baseUrl | Advertised output | Effective budget | Works on qi ≥ 0.85 |
| --- | --- | --- | --- | --- |
| Direct ScaleDown | `https://api.scaledown.ai/v1` | 4000 (hard cap) | 4000 | yes - extension registers a non-streaming transport |
| OpenRouter / Kilo | `https://openrouter.ai/api/v1` | 4000 | 4000 (registry value) | yes |

The registry's `maxTokens` is an upper bound: the adapter never raises it, and
only lowers it for the direct route's documented cap. A gateway's advertised
limit is not a guarantee, so the **inner `finish_reason` in ScaleDown's JSON
envelope** is always the authoritative truncation signal.

**Recommendation:** the OpenRouter route is the easiest choice because it needs
no transport, but both routes now share the same 4000-token budget; opt in by
adding the model as shown in "A model you expect is not listed". The direct
route is functional too, with its 4000-token cap enforced by the transport.

### Setup

The model must be registered with qi, because qi's OpenRouter catalog drops
models that cannot drive tools (ADR-0001). Add it to
`~/.qi/agent/models.json` (OpenRouter example above). A direct provider pointing
at `https://api.scaledown.ai/v1` is supported by the non-streaming transport; it
needs a resolvable API key so the transport can be registered. Auth uses the
host's normal credential flow (`x-api-key` or `Authorization: Bearer` both work
for ScaleDown), then select it:

```
/compact-model scaledown/summarize     # OpenRouter route, 4000 tokens
/compact-model test                    # plain probe + envelope check
```

### What the adapter does

- Renders the transcript as plain text with no `tool`/`toolResult` roles. The
 **direct** route uses one role-labelled user message; its transport sends
 `model`, `messages`, and `max_tokens` only (no `stream`, no tools);
 the **gateway** route keeps per-message boundaries, segments oversized
 messages, and lets the host map-reduce ~48k-token chunks.
- Clamps the output budget route-aware and clears unsupported sampling
 parameters (ScaleDown accepts only `max_tokens`).
- Unwraps the JSON envelope on the direct route and persists the parsed
 `summary` (plus the host's `<read-files>`/`<modified-files>` block); on the
 gateway route, which returns plain markdown, it persists that text. The raw
 JSON is never persisted.
- Refuses an inner `finish_reason: "length"` result on the direct route even
 when the outer reason is `"stop"`; on the gateway the host's outer reason and
 split-and-retry guard truncation (R-SUMMODEL-007/028).

### Trade-off

The gateway advertises 4000 output tokens and the direct API stops at 4000 as
well (probed 2026-12-22: `max_tokens: 4000` is honoured, `16384` is accepted but
still stops at 4000 - ADR-0009 addendum 3). Both are shown in the picker and the
probe reports the effective budget. ScaleDown offers a higher limit on request
(neal@scaledown.ai); if that limit rises, the direct cap constant is the single
place to update. The direct transport never sends more than 4000 `max_tokens`,
whatever the caller asks.

### Large sessions and the gateway chunker

A session that has never compacted successfully keeps its entire transcript in
the next `messagesToSummarize`; failed compactions persist nothing, so the span
only grows. Sending a 1M+ token span as one request is what produces a gateway
`400` or `504`, so the gateway route no longer does that:

- Each message keeps its boundary; tool calls and results are rendered as text
 inside plain user messages. The host sees N messages, so qi's own chunker,
 sequential folding, and split-and-retry run as they would for any other model.
- Any message larger than half a chunk (a giant `read`/`repomix` output) is split
 on newline boundaries into `[part i/n]` messages, so one huge tool result can
 never form an unsplittable chunk.
- The extension hands `compact()` a shaped `contextWindow` derived from qi's real
 chunk formula (`floor(window * 0.4)`), targeting **48000 input tokens per
 chunk** by default (`QI_SCALEDOWN_CHUNK_TOKENS` override, clamped to
 [16000, registry ceiling]). This is request shaping only: the extension never
 chunks, retries, or calls the provider itself.
- It never raises the window, and the original preparation is never mutated.
 The direct route keeps the single-message flatten and is handled by the
 non-streaming transport.

The first compaction of an already-huge session is therefore several sequential
gateway requests (slow), and each chunk's summary must fit the 4k output budget.

**Unsticking a session that has never compacted:** select a large-context,
non-ScaleDown model, run `/compact` once so a baseline summary is persisted, then
switch back to `openrouter/scaledown/summarize`. From then on ScaleDown only sees
the incremental span (previous summary + new messages), which its 4k output
handles comfortably. The timeout warning says this too, and reports the failed
span size and chunk window so the cause is visible.

`/compact-model status` prints `ScaleDown gateway chunk target: <n> input
tokens/chunk` when a gateway ScaleDown model is effective.

**When the summariser fails:** if qi's `compactionModel` is the ScaleDown model
itself (or a capability-blocked ref), returning to qi's built-in compaction
would call that same model without the adapter. Instead, the extension runs one
fallback `compact()` with the **session model** and the unmutated preparation,
inside the same single-flight guard, and says so in the warning. Later
compactions in that session keep recovering silently with the session model
until you change `/compact-model`. Aborts still produce no notification and no
fallback call.

### Error remedies

| Response | Meaning | What happens |
| --- | --- | --- |
| 400 "no input text" | Flattening produced nothing | Prevented before the call (silent abstain) |
| 402 | Insufficient credits | One warning; built-in compaction takes over |
| 400 "Streaming is not supported" | The non-streaming transport was bypassed | One capability warning naming `/compact-model` re-selection (or the OpenRouter route); the ref is blocked for the session |
| 422 | Malformed request body | One warning naming a compatibility problem |
| 500 / 504 | Inference unavailable / timeout | One transient warning with the span size, chunk target, and the unsticking recipe; recovers with the session model when the host ref is ScaleDown (R-SUMMODEL-021/035) |
| 400 streaming (unadapted direct route) | ScaleDown direct rejects qi's streaming request | Refused at selection; an already-persisted ref recovers with the session model |
| Inner `finish_reason: "length"` | Summary hit the cap | One warning; the summary is **not** persisted |

## What gets summarised (active working window vs raw history)

qi never re-summarises the whole lifetime transcript. `prepareCompaction()` walks
back to the latest persisted `compaction` entry and builds
`messagesToSummarize` from that entry's `firstKeptEntryId` to the next cut
point. The previous summary is passed separately as `previousSummary`, the
recent `keepRecentTokens` tail stays untouched, and the system prompt is never
summarised or deleted. So after a successful compaction the next span is
"previous summary + new messages".

Failed compactions are the catch: nothing is persisted, so the span stays at the
full un-compacted history and grows every turn. That is why a session can report
a 1.2M-token working context even though successful compactions would keep it
small, and why the unsticking recipe above starts with one successful
compaction under a large-context model.

## Persisted state

The extension's state file at
`<agentDir>/extensions/qi-compact-summariser/state.json` no longer stores a
selection. It is a versioned v4 document
(`{ version: 4, selection: null, proactiveThreshold?, updatedAt }`) written and
read with `node:fs/promises`, so persistence behaves identically under Bun and
Node >= 22.19 (ADR-0007/0008/0010).

- Reads are total: malformed JSON, an unknown version, or a non-null v4
 selection is moved aside as `state.json.corrupt-<timestamp>` and treated as an
 empty state. A broken file never blocks compaction.
- A v1, v2, or v3 file is upgraded lazily on load. The original bytes are kept
 once in `state.json.v1.bak` / `.v2.bak` / `.v3.bak`.
- A v3 selection is imported into qi's `compactionModel` **once** (ADR-0010). An
 existing qi setting always wins and is never overwritten; the extension
 selection is discarded with one notice. A failed settings write leaves the v3
 file untouched, uses the selection for that session only, and retries on the
 next load.
- A v4 file with `selection: null` is never rewritten.

To run the migration explicitly after upgrading (safe to re-run), from the
**main checkout after merge**:

```bash
bun run migrate-state
```

It reports `missing`, `already-v4`, `migrated`, `imported`, `superseded`,
`import-failed`, or `quarantined`, and never creates a file when none exists.
The script is not shipped in the npm package; lazy migration covers normal use.

### Rollback

The only qi key this extension writes is the top-level `compactionModel` in the
**global** settings file (`<agentDir>/settings.json`). To roll back past the v3
import, clear that key in qi's settings (or with `/compact-model clear`) and
restore the state backup you need. Restoring a backup alone is not enough: the
cleared key prevents the host from continuing to use the imported model.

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
- **Aborts are silent.** An aborted compaction notifies nobody and terminates the host run with `{ cancel: true }` (ADR-0012), so qi never re-summarises with an already-aborted signal.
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

- At the end of a turn, when the extension intercepts compaction and context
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

Proactive compaction is completely inert when the extension is not intercepting
(a non-adapter qi setting, no setting, or `/compact-model host`), when the
summariser is capability-blocked, or when it is off. In those cases qi's own threshold
compaction behaves exactly as if this extension were absent.

**Known limitations (ADR-0008):** the extension cannot change qi's own
`compaction.thresholdRatio`, cannot observe a background result the host
discards as stale, and cannot force the hot-swap earlier than the host's next
safe boundary. Waiting for a proactive summary to *start* is bounded, because
the host resolves auth before invoking the hook.

### Supersedes and the red "Operation aborted" box

The host discards any in-flight background summarisation when a newer
compaction request arrives: `compactInBackground()` and blocking `compact()`
both call `_abortBackgroundCompaction()`, and so do the host's own threshold
and overflow auto-compaction paths. It also cannot be observed from an
extension - `ExtensionContext` exposes no background-compaction state. Without
a guard, the proactive trigger re-requested the same summary at the next turn
end, throwing away a nearly-finished one each time until a compaction failed.

Since ADR-0014/R-SUMMODEL-038:

- The proactive trigger is inert while an extension flight or a pending
 proactive request is live, and for 60 seconds after a supersede, so the
 replacement summary can finish instead of being re-requested.
- A supersede is announced once per burst at info severity: `Previous
 background summary was superseded by a newer compaction request;
 re-summarising.` That line is normal, not a failure. The extension still
 issues exactly one fresh host `compact()` call for the replacement, and
 abort-shaped outcomes never reach the warning or error channel.
- Abort detection covers the bare host forms (`Operation aborted`, `Operation
 was aborted`, `This operation was aborted`) and structured non-`Error`
 rejections.

A red `Operation aborted` block over an in-flight tool call is different: in
the installed host it is a **tool execution** rejection raised when the turn's
abort signal fires, and the only compaction path that aborts a live turn is
blocking `compact()` (`await this.abort()`). Interactive `/compact` uses the
non-destructive background path, so it does not abort a running turn. This
extension never calls blocking compaction - every `ctx.compact(` call site
passes `background: true` - so that case comes from a blocking caller outside
this extension (RPC/SDK manual compaction) or from a user abort, and cannot be
prevented here (ADR-0001). Use the background/proactive path, or wait for the
turn to end, when you do not want a turn aborted.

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
| `Summarization failed: The operation was aborted.` | A compaction was superseded (overflow recovery or a newer request aborted the old one). Returning `undefined` made qi re-summarise with the same dead signal, which it then misreported as a failure. | Upgrade: the extension returns `{ cancel: true }` on every observed abort, so the host run terminates silently; aborted owners also release every waiter and a dead flight is dropped after 250 ms, so the next `/compact` starts a fresh call (R-SUMMODEL-009/025, ADR-0012). |
| `400: Tool calls and tool messages are not supported` | The summariser cannot accept a coding transcript. This is a permanent model-choice error, not a timeout. | The extension now blocks that model for the session, warns once, and falls back to qi's built-in compaction. Pick a tool-capable model with `/compact-model`, or `/compact-model host`. |
| `Context overflow recovery failed: ... 400 ... ScaleDown` | qi's own `compactionModel` setting points at the same incompatible model, and host overflow recovery uses it independently of this extension. | Change it in qi: **Settings -> Compaction model** (the extension cannot write qi settings, ADR-0005). |
| Context grows to the limit and every automatic compaction fails | Nothing started a summary early enough. | Keep proactive compaction enabled (default 0.75) or lower `QI_COMPACT_THRESHOLD`; run `/compact-model status` to confirm which model is effective. |

**Known limitation:** the extension can only cancel runs it intercepts. When it
abstains entirely (a healthy non-adapter qi `compactionModel`, per ADR-0010),
a superseded host-owned background run can still surface the host's own
misclassified-abort warning. That is a qi-core bug, tracked separately; it
cannot be fixed from this repository (ADR-0001).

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