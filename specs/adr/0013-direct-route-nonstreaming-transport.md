# ADR-0013: Non-streaming transport for the ScaleDown direct route

Status: accepted

Date: 2026-12-18

Supersedes: ADR-0011 decision 2 (direct-route selection refusal)

Amends: R-SUMMODEL-006 (a provider transport adapter is permitted)

## Context

qi always drives compaction through an `AssistantMessageEventStream`.
ScaleDown's direct API (`api.scaledown.ai`) rejects streaming requests with
HTTP 400 (incident W-40). ADR-0011 worked around this by refusing to persist a
direct-route ref, which left the direct route permanently unusable.

Verified against qi 0.85.2 (`dist/core/compaction/compaction.js`,
`dist/core/provider-composer.js`):

- `compact()` passes its `streamFn` argument to `completeSummarization()`, which
  calls `streamFn(...).result()` when supplied and otherwise falls back to the
  global `completeSimple()`. The global path never sees extension-registered
  providers, so compaction needs the explicit `streamFn`.
- `ExtensionAPI.registerProvider(id, { api, streamSimple })` installs a custom
  transport for registry paths (`ctx.modelRegistry.complete`, session-model
  calls). `api` is required whenever `streamSimple` is present, and omitting
  `models` preserves the existing catalog/`models.json` models.

## Decision

Register a non-streaming transport for every direct-route ScaleDown provider and
supply the same function as `compact()`'s `streamFn`:

1. `src/scaledown-stream.ts` performs ONE `fetch` with `stream` omitted and
   `max_tokens <= 4000` (ADR-0009 addendum 3), then replays the answer as
 synthetic assistant-message events (`start`, `text_*`, `done` or `error`). It
 never throws; aborts end as `stopReason: "aborted"` and are silent upstream.
2. The response content is passed through VERBATIM, including the JSON envelope,
   so `unwrapScaleDownSummary` and the inner-`finish_reason: "length"` refusal
   remain the single summary parser and truncation guard (R-SUMMODEL-027/028).
3. Registration is attempted on every `session_start`; the adapted provider set
   is stored on the session. A registration failure only means that provider
   keeps the ADR-0011 refusal behaviour.
4. The direct-route guard, candidate annotation, `status` warning, probe, and
   proactive inertness now apply only to **unadapted** providers. Adapted
   providers can be selected, tested, and compacted.
5. The host still owns chunking, split-and-retry, budget clamping, the
   truncation guard, file-op tracking, single-flight, and persistence.

## Consequences

- The ScaleDown direct route works end to end on a streaming host without a
  core change; the selector no longer needs a workaround.
- Direct-route output is capped at 4000 tokens (ADR-0009 addendum 3), so inner
  `finish_reason: "length"` remains a real, guarded failure mode.
- Providers whose transport registration fails are still selectable only via
  the gateway route, exactly as under ADR-0011.
- If a transport is bypassed and a streaming 400 surfaces, `errors.ts`
  classifies it as a capability failure and the warning names
  `/compact-model` re-selection, which re-registers the transport.

## Alternatives rejected

- Patch qi core with a `supportsStreaming: false` compat flag: violates
  ADR-0001's zero-core-surface rule and the reference repo is read-only.
- Keep the selection refusal: a permanent workaround; the direct route stays
  dead.
- Have the extension call `complete()` and fabricate a `CompactionResult`:
  bypasses the host truncation guard (R-SUMMODEL-007).

## Compliance checklist

- Request body contains no `stream` key, no `tools`, no sampling params, and
  `max_tokens <= 4000` (`test/scaledown-stream.test.ts`).
- `unwrapScaleDownSummary` remains the only JSON-envelope parser; the transport
  returns raw text.
- `test/abort-cancels-host-run.test.ts` passes unchanged.
- The extension factory never throws; registration errors are logged.
- No file in the qi monorepo is modified or imported.

## Addendum (2026-12-24): per-chunk envelope unwrapping and sequential folding

Decision 2 passed the direct JSON envelope through verbatim so
`acceptScaleDownResult()` could unwrap it once after `compact()` returned. That
required single-message flattening (`shapePreparationForPlainText()`), which
caused `generateSummaryWithUsage()` (`currentMessages.length < 2`) to bypass
chunking and split-and-retry on large contexts (e.g. 500k tokens against the
4000-token output cap).

Updated behaviour for adapted direct providers:

1. `streamScaleDownDirect()` unwraps each response through
   `unwrapScaleDownSummary()` (fail-closed: malformed envelopes terminate the
   stream with a `422:` error).
2. Either outer or inner `finish_reason === "length"` is mapped to
   `output.stopReason = "length"`, so qi's truncation guard and split-and-retry
   engage on every chunk (R-SUMMODEL-007/028 still hold).
3. `handleSessionBeforeCompact()` shapes adapted direct-route preparations with
   `shapeGatewayPreparation()` and `shapeScaleDownGatewayModel()` (48k default
   chunk target, `QI_SCALEDOWN_CHUNK_TOKENS` override, oversized-message
   segmentation), enabling qi's sequential folding with clean plain-text
   `<previous-summary>` handoffs between chunks.
4. `acceptScaleDownResult()` and `/compact-model test` accept already-unwrapped
   plain text for adapted direct providers while still unwrapping envelopes if
   present.
