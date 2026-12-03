# ADR-0011: Chunk-safe gateway shaping and adapter-failure fallback

Status: accepted

Date: 2026-12-06

Supersedes parts of: ADR-0009 addendum 2 (chunk target), ADR-0010 (fallback
consequence when qi's `compactionModel` is itself the adapter model).

## Context

Live use of `openrouter/scaledown/summarize` on qi 0.85.2 still produced
`504` gateways errors on an active un-compacted span of roughly 180k tokens,
and the fallback after a failed adapter call immediately produced
`400 status code (no body)`.

ADR-0009 addendum 2 fixed the single-message short-circuit but shaped the
gateway window to 200k tokens. That is still far too large:

1. 200k tokens per HTTP request exceeds the gateway/Cloudflare origin timeout
   (~100s) even though it is below the advertised 1M window.
2. A single oversized message (e.g. a 100k-token `toolResult`) is unsplittable
   by the host: a one-element chunk cannot be split on a length failure
   (`chunk.length < 2` guard).
3. After ADR-0010 unified selection into qi's `compactionModel`, returning
   `undefined` no longer means "use the session model". qi's built-in
   compaction calls the same `compactionModel` **without the adapter**, so a
   ScaleDown `hostRef` fails again (and a direct-route `hostRef` fails with a
   streaming 400). The adapter's failure path therefore has to run the fallback
   itself.

## Gate findings (qi 0.85.2, `@bramburn/qi-coding-agent`)

Source: `dist/core/compaction/compaction.js`.

- **G1 — span semantics: confirmed.** `prepareCompactionResult()` scans back
  for the last `compaction` entry, sets `boundaryStart` to the index of that
  entry's `firstKeptEntryId` (else `prevCompactionIndex + 1`), and fills
  `messagesToSummarize` only from `boundaryStart` to the cut point.
  `previousSummary` is rendered separately as `<previous-summary>`; the recent
  tail (`settings.keepRecentTokens`) is kept and system prompts are not
  touched. Failed compactions write no entry, so the span accumulates until one
  succeeds. Documented in README as the active working window.
- **G2 — chunk sizing: formula differs from the original plan assumption.**
  `generateSummaryWithUsage()` computes
  `budget = min(MAX_CHUNK_TOKENS=100_000, max(MIN_CHUNK_TOKENS=20_000,
  floor(model.contextWindow * 0.4)))`, and skips chunking when
  `total <= budget || currentMessages.length < 2`.
  `reserveTokens` feeds only the output cap in `generateSummaryChunk()`, not
  the chunk budget. Therefore a target of 48k input tokens per chunk requires
  `contextWindow ≈ 48_000 / 0.4 = 120_000`, **not** `48_000 + reserveTokens`
  (which would yield ~25.7k chunks). This ADR uses 0.4.
- **G3 — multi-chunk result: confirmed.** Chunks fold sequentially by passing
  each chunk's text as the next `previousSummary`; `compact()` then appends the
  `<read-files>`/`<modified-files>` block once and returns one plain-text
  summary. `unwrapScaleDownSummary(text, { allowPlainText: true })` preserves
  both the merged markdown and that suffix verbatim. An outer
  `stopReason: "length"` is thrown inside `generateSummaryChunk()` and becomes
  the host's split-and-retry before the extension sees a result.
- **G4 — deliberate test updates: see "Test changes" below.** No test is
  deleted; every changed assertion is listed.

## Decisions

### 1. Gateway chunk target: 48k input tokens, oversized messages segmented

`resolveScaleDownGatewayChunkTokens()` returns the target chunk budget:
default `48_000`, `QI_SCALEDOWN_CHUNK_TOKENS` override, clamped to
`[16_000, min(100_000, floor(registryWindow * 0.4))]`. The shaped model sets
`contextWindow = min(registryWindow, ceil((chunkTokens + 1) / 0.4))`, so the
host's own formula produces exactly the requested chunk size. The window is
never raised.

Gateway messages keep their boundaries and order, with tool calls/results
rendered as text and no `tool`/`toolResult` role or `toolCall` block. Any
message estimated above half the chunk budget is split on newline boundaries
into sequential `[part i/n]` plain `user` messages, so even one giant
`toolResult` yields at least two host messages and can be split-and-retried.
The original `event.preparation` is never mutated.

The 48k target is a request-shaping choice only: the extension never chunks,
retries, or calls a provider itself (R-SUMMODEL-006 as amended).

### 2. Direct-route ScaleDown is rejected at selection time

`isUnsupportedScaleDownDirect()` is true for `api.scaledown.ai` / provider
`scaledown` ScaleDown models. `/compact-model` refuses to write such a ref to
qi's global `compactionModel`, names the OpenRouter route instead, and leaves
settings untouched. Candidate rows say `streaming unsupported`, `status` warns
when qi's setting already holds one, and the proactive watcher stays inert for
it. Rationale: W-40 proved the direct API rejects the streaming requests qi
always sends, so persisting it can only break overflow recovery.

### 3. Adapter failure falls back to the session model inside the flight

When `hostRef` resolves to a ScaleDown model (any route) or to a
capability-blocked ref, qi's built-in compaction would call that same broken
model unadapted. So after a failed adapter call — and on later compactions when
the ref is already blocked — the hook runs exactly one
`compact(event.preparation, ctx.model, ...)` with the unmutated preparation,
provided the session model exists, is distinct from the failed ref and from
`hostRef`, is not ScaleDown, is not capability-blocked, and has auth. Aborts
remain completely silent (R-SUMMODEL-009). Failures of the fallback call are
swallowed after the first warning; a blocked `hostRef` that already warned
emits no duplicate banner.

## Consequences

- ~180k active tokens become ~4 sequential ~48k-token gateway requests instead
  of one request that times out.
- A huge single tool output can no longer defeat chunking.
- Setting the direct route is impossible through the extension; users who
  already persisted it keep working through the session-model fallback until
  they change the setting.
- `qi`'s built-in compaction is still used unchanged when `hostRef` is absent or
  is a healthy non-adapter model (R-SUMMODEL-010).

## Test changes (G4)

Changed expectations live in `test/scaledown.test.ts`,
`test/summarise-scaledown.test.ts`, `test/command.test.ts`,
`test/candidates.test.ts`, and `test/proactive.test.ts`; each changed test is
listed in the commit message that changes it. Additions cover the 48k window
math, oversized-message segmentation, direct-route selection refusal, candidate
annotation, proactive inertness, and session-model fallback (success, no-auth,
aborted, no-session-model).
