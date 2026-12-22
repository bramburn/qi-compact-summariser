# ADR 0009: ScaleDown summariser adapter with route-aware output budgets

Status: accepted

## Context

Selecting ScaleDown's `summarize` model as the compaction summariser produced:

```
400: {"message":"Tool calls and tool messages are not supported","code":400,
 "metadata":{"provider_name":"ScaleDown"}}
```

ScaleDown's `/v1/chat/completions` endpoint is OpenAI-compatible in shape but
not in semantics:

1. **Message roles.** Only `system` (summary instructions) and a final `user`
   message (the text to summarise) are accepted. Any tool call or tool message
   is rejected with the 400 above.
2. **Response envelope.** On the direct API, `choices[0].message.content` is a JSON *string*
   carrying `{summary, input_chars, output_chars, latency_ms, input_tokens,
   finish_reason, notice, ocr_text}`. Persisting the raw content would store
   JSON as the summary.
3. **Hidden truncation.** The outer chat-completion `finish_reason` can be
   `"stop"` while the envelope's inner `finish_reason` is `"length"`. The host's
   truncation guard only sees the outer value, so R-SUMMODEL-007 would be
   silently violated.
4. **Fixed behaviour.** No streaming, fixed sampling, and a hard output cap.

The cap is **route-dependent**:

- Direct `https://api.scaledown.ai/v1`: `max_tokens` defaults to and is capped
  at 1000 (`https://docs.scaledown.ai/api-reference/summarize.md`).
- OpenRouter `scaledown/summarize`: the endpoints API advertises
  `max_completion_tokens: 4000`, `context_length: 1000000`, and
  `supported_parameters: ["max_tokens"]` only
  (`https://openrouter.ai/api/v1/models/scaledown/summarize/endpoints`).
  Pricing aggregators report the same 4000 for the gateway routes.
- The gateway's advertised number is not a guarantee: the upstream may still
  cut at 1000. Therefore the **inner `finish_reason` is the only authoritative
  truncation signal on every route**; the number is budgeting information.

## Host integration gates (verified against `@bramburn/qi-coding-agent@0.85.2`)

- **G1 (preparation shape).** `compact()` destructures `preparation` and renders
  the provider request from `messagesToSummarize` / `turnPrefixMessages` via
  `convertToLlm()` + `serializeConversation()`. Replacing those arrays with one
  plain user message is supported and yields a request with a single user role
  and no tool content. `firstKeptEntryId`, `tokensBefore`, `fileOps`, and
  `settings` must be preserved because the host uses them for the result and
  the appended file-operation block.
- **G2 (streaming).** `completeSummarization()` uses `completeSimple()` when the
  caller does not inject a `streamFn`. The host's summarisation path is
  therefore non-streaming by default, which matches ScaleDown. No per-model
  streaming flag is required and no `streamFn` is injected.
- **G3 (result text).** `compact()` returns `CompactionResult.summary`, which the
  host persists only after the hook resolves. `compact()` also appends
  `formatFileOperations(...)` **after** the model text. Unwrapping must
  therefore parse the leading JSON object and re-append the trailing file-op
  block.

A single flattened message also means `generateSummaryWithUsage()` does not
chunk (`currentMessages.length < 2` short-circuits chunking). That is
deliberate: it guarantees exactly one provider envelope, so inner truncation
can be validated for the whole summary. Multi-chunk map-reduce would produce
intermediate envelopes that cannot be validated or unwrapped from an extension.

## Decision

1. Introduce a documented provider-adapter layer with ScaleDown as the first
   adapter. The adapter changes only request formatting, budget hints, and
   response validation around **one** host `compact()` call. Chunking, retry,
   file-op tracking, and persistence stay host-side.
2. Flatten the preparation transcript into one role-labelled plain-text user
   message. Tool calls and tool results become text lines; system messages are
   dropped (the host supplies its own system prompt). An empty result abstains
   before any call.
3. Detect ScaleDown by model identity (`scaledown/…`, or `summarize` /
   `summarize-1` on a ScaleDown provider/base URL) and classify the route:
   `direct` for `api.scaledown.ai` or a `scaledown` provider, `gateway`
   otherwise.
4. Resolve the output budget route-aware:
   - direct: `min(registry maxTokens || 1000, 1000)`;
   - gateway: `registry maxTokens || 1000` (never raised by the extension).
   The model clone passed to `compact()` gets that `maxTokens`, `samplingParams`
   is cleared, the thinking level is `"off"`, and the forwarded
   `summaryMaxTokens` is clamped to the same budget.
5. Unwrap the envelope: parse the leading JSON object, reject non-JSON or a
   missing/non-string/empty `summary`, re-append any host file-op suffix, and
   reject inner `finish_reason === "length"` with one route-aware warning.
6. Extend the error taxonomy with `billing` (402) and `request` (400 "no input
   text", 422). 500/504 remain `transient` with the existing wording.
7. `/compact-model test` uses a plain user-only probe for ScaleDown, unwraps the
   envelope, and reports the route and effective budget. Picker rows display
   and rank ScaleDown by the route-aware budget (direct 1000, gateway 4000 for
   the OpenRouter entry).

This **amends R-SUMMODEL-006**: the `preparation` object is no longer
byte-identical for adapter models. The amendment is narrow - adapters may
reshape messages and lower budgets, but may not add chunking, retry, or direct
provider calls.

## Consequences

- ScaleDown summaries are shorter than a large-budget model's, especially on
  the direct route (1000-token hard cap). Users opt in by selecting the model;
  the cap is surfaced in the picker, the probe, and the truncation warning.
- The gateway route is preferred for compaction because 4x the budget means
  richer summaries; the registry value keeps this current if ScaleDown raises
  limits or ships another model.
- Envelope parsing is a drift surface. It is pinned by fixture tests copied
  from the documented example and fails closed, degrading to the built-in
  compaction rather than persisting garbage.
- Because the adapter deliberately flattens to a single message, the host does
  not map-reduce a long transcript for these models. Very large sessions are
  bounded by the provider's input limit and fail with a warning instead of
  producing an unverifiable multi-envelope summary.
- Non-ScaleDown models take the unchanged path; a regression test pins their
  `compact()` arguments.

## Rejected alternatives

- **Direct provider call plus our own chunker.** Reimplements host behaviour and
  violates ADR-0001 and R-SUMMODEL-006.
- **Tell users to avoid ScaleDown.** The model is a legitimate cheap
  summariser; the incident was an integration gap, not a bad model choice.
- **Hard-code 4000 for every gateway.** Goes stale when ScaleDown changes
  limits; the registry value plus inner-length rejection is safer.
- **Unwrap per chunk via a custom `streamFn`.** Would require re-supplying the
  host's non-streaming completion path and creates a second drift surface; the
  single-message flattening avoids the need.
## Addendum (2026-12-06): live route behaviour

Live testing against qi 0.85.2 produced two corrections:

1. **qi always streams compaction.** `compact()` calls `completeSimple`, which
   streams internally and sends `stream: true` + `stream_options`. ScaleDown's
   direct API rejects that with `400 Streaming is not supported for this model`.
   The direct route therefore cannot summarise on qi 0.85.2. It fails once with
   an actionable warning, blocks the ref for the session, and falls back to the
   host. The OpenRouter/Kilo route supports streaming and remains usable.
2. **The gateway strips the envelope.** `openrouter/scaledown/summarize`
   returns the summary as plain markdown, not `{summary, finish_reason}`.
   `unwrapScaleDownSummary` therefore accepts plain text on the gateway route
   only; the direct route stays fail-closed. Gateway truncation is left to the
   host's outer finish-reason check.

## Addendum 2 (2026-12-06): chunk-safe gateway shaping

The single-message flatten was justified by the need to see ScaleDown's inner
`finish_reason` for the WHOLE summary. W-39 falsified that premise on the
gateway: OpenRouter returns plain markdown, so the host's outer finish-reason
check is the truncation signal there. One message now costs everything and buys
nothing:

- `generateSummaryWithUsage()` in
 `dist/core/compaction/compaction.js` computes
 `budget = min(MAX_CHUNK_TOKENS=100_000, max(MIN_CHUNK_TOKENS=20_000,
 floor((model.contextWindow || 128_000) * 0.4)))`, then
 `if (total <= budget || currentMessages.length < 2) chunks.push(currentMessages)`.
 A one-message preparation therefore always bypasses chunking, and a 1.2M-token
 span becomes one request that exceeds the gateway window (400) or its timeout
 (504).
- Because failures never persist (R-SUMMODEL-007), that span never shrinks, so
 every retry is larger than the last. A live 1.2M session looped on this.

### Decisions

1. **Gateway: per-message flattening.** Message count and order are preserved;
 system and empty messages are dropped; tool calls/results are rendered as text
 inside user/assistant messages. No `tool`/`toolResult` role survives. The host
 sees N messages, so its chunker, sequential folding, and split-and-retry
 (`MAX_SPLIT_DEPTH=2`) apply unchanged.
2. **Gateway: shaped window.** `shapeGatewayModel()` lowers `contextWindow` to
 `resolveGatewayChunkWindow()`: default 200000, `QI_SCALEDOWN_CHUNK_TOKENS`
 override, clamped to [16000, registry window], malformed values ignored. That
 yields ~80k-token chunks instead of the 100k cap. Shaping only; the host owns
 every chunk decision (R-SUMMODEL-006 as amended).
3. **Direct: unchanged.** Single-message flatten stays (and the route is blocked
 on streaming hosts, W-40). The single-message rule is now a direct-route rule.
4. **Diagnostics.** Transient and truncation warnings report the span
 (messages, `tokensBefore`, chunk window) and, when `previousSummary` is absent,
 the recovery recipe: compact once with a large-context non-ScaleDown model to
 persist a baseline, then return to ScaleDown. `/compact-model status` prints the
 shaped window for a gateway ScaleDown model.

### G1/G2/G3 evidence (qi 0.85.2)

- **G1 (span semantics).** `prepareCompactionResult()` scans backwards for the
 last `compaction` entry, sets `boundaryStart` to the index of that entry's
 `firstKeptEntryId` (or `prevCompactionIndex + 1`), and only then fills
 `messagesToSummarize` from `boundaryStart` to the cut point. `previousSummary`
 is passed separately and rendered as `<previous-summary>`. So a successful
 compaction really does shrink the next span; failed ones (no compaction entry)
 do not.
- **G2 (chunk sizing).** `generateSummaryWithUsage()` reads only
 `model.contextWindow` for the chunk budget (formula above) and
 `model.maxTokens` (via `generateSummaryChunk`) for the output cap. `reserveTokens`
 enters the output cap, not the chunk size. Shaping `contextWindow` is therefore
 the correct lever.
- **G3 (multi-chunk result shape).** `compact()` folds chunks by passing each
 chunk's text as `previousSummary` to the next, then appends the file-operation
 block once. The return value is one plain-text summary string, which the
 gateway `allowPlainText` unwrap accepts unchanged; the outer `stopReason:
 "length"` is thrown by `generateSummaryChunk()` and turned into a split retry
 before the extension ever sees a result.

Expected first-run cost: the initial compaction of a very large session is
several sequential gateway requests. The recovery recipe is still the fastest
way to unstick an already-huge session.

## Addendum 3 (2026-12-22): the direct output cap is 4000, not 1000

Decision 4 capped the direct route at 1000 `max_tokens`, following the published
`max_tokens` default. Live probing of `POST https://api.scaledown.ai/v1/chat/completions`
with `model: summarize` shows that cap is stale:

| `max_tokens` sent | outer `finish_reason` | inner `finish_reason` | `output_chars` | inner `notice` |
| --- | --- | --- | --- | --- |
| 1000 | `stop` | `stop` | 341 | none |
| 4000 | `length` | `length` | 10918 | "reached the 4000-token output limit" |
| 16384 | `length` | `length` | 10698 | "reached the 4000-token output limit" |

So the direct API honours 4000 output tokens, and requests above 4000 are
accepted but still stop at 4000 (the notice names the real limit). The 1000
value was never a server-side rejection - it only caused shorter, needlessly
truncated summaries. `SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS` and
`SCALEDOWN_DIRECT_MAX_TOKENS` are both 4000; the truncation warning interpolates
the constant so it cannot drift again. The inner `finish_reason` remains the
authoritative truncation signal, and the transport still never sends more than
the cap. `DEFAULT_OUTPUT_TOKENS` stays 1000 for a registry that advertises no
budget.
