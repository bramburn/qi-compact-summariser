# ADR-0013: Direct ScaleDown summarisation with a non-streaming transport

Status: accepted

Date: 2026-12-07

Supersedes parts of: ADR-0011 §2 (the direct route is no longer permanently
blocked), ADR-0009 addendum 3 (the direct output cap is 4000, not 1000).

## Context

ADR-0011 made `openrouter/scaledown/summarize` chunk-safe, but live sessions
still failed:

1. A gateway request timed out with `504` once the span was large. Chunking
   reduced the size but did not remove the gateway's own timeout and
   multi-segment input handling.
2. The gateway route renders one user message per host segment. That was
   believed to preserve structure. Two live probes (`gateway-parity`, run from
   `scripts/probe-scaledown.ts`) disproved it: the single-message probe
   preserved every marker ("ALPHA bravo charlie"), while a three-message input
   retained only the last message's content ("Charlie"). ScaleDown reads only
   the **last user message** as `input`. Every earlier segment is silently
   dropped, including the previous summary and tool results.
3. The direct `summarize` API documents a 4000-token output default and hard
   maximum, not the 1000 the repository had pinned. It also documents that
   `stream: true` is rejected with
   `400 Streaming is not supported for this model`, which is why ADR-0011
   blocked the route instead of adapting it.

The direct route is therefore both the only lossless route and the only route
that lets this extension control the wire format. qi's `compact()` always
streams, but it accepts a `streamFn` argument, so a non-streaming transport can
be injected without reimplementing chunking, retries, truncation, or
persistence.

## Decision

1. **Keep the host as the only chunker.** The extension still hands `compact()`
   a shaped `contextWindow` and per-message preparation. qi decides chunk
   boundaries, fold order, split-and-retry, and the outer truncation guard.
2. **Inject a non-streaming transport on the direct route.** A `streamFn`
   performs one `POST /v1/chat/completions` with `stream` absent, joins every
   message in the host chunk into exactly **one** user message, and synthesizes
   the assistant message and event stream the host expects. The inner
   `finish_reason` is mapped to `stopReason: "length"` so the host's existing
   guard fires unchanged.
3. **Prefer direct whenever a key resolves.** `QI_SCALEDOWN_DIRECT=off`
   restores ADR-0011 exactly: the direct ref is blocked, `/compact-model`
   refuses it, and compaction falls back to the session model. With a key,
   direct mode overrides the gateway route too, because the gateway still drops
   input segments.
4. **Keep the wire request minimal.** No `stream`, `temperature`, `top_p`,
   `document`, or `document_mime_type`; `max_tokens` is clamped to
   `[1, 4000]`. Auth is `x-api-key` from `SCALEDOWN_API_KEY` (or
   `QI_SCALEDOWN_API_KEY`), never echoed to a user-visible surface.
5. **Bound the work per compaction.** A timeout ladder retries the same 48000
   target once on a 429, then halves to 24000 and floors at 16000
   (`QI_SCALEDOWN_CHUNK_FLOOR`). Non-transient errors stop the ladder
   immediately; only the final exhaustion emits one merged warning naming every
   target, latency, the last error, and the span.
6. **Report the documented hard cap.** The budget is 4000 on both routes; an
   inner `length` warns that no setting can raise it and that ScaleDown grants
   higher limits on request.

## Consequences

- A 5-message chunk becomes one user message and one HTTP request; a 120k-token
  span is several sequential requests of at most ~48k input tokens each.
- Gateway users are warned in `/compact-model status` that earlier segments can
  be dropped. The warning disappears when direct mode is active.
- The extension now performs network I/O. It remains a zero-runtime-dependency
  package: it uses the platform `fetch` and type-only imports from
  `@bramburn/qi-ai`.
- qi's own built-in compaction never runs the injected `streamFn`. Persisting a
  direct ref therefore still breaks overflow recovery; `/compact-model` says so
  when it writes the setting.
- Host split-and-retry still applies because the transport does not chunk. On a
  synthesized `length`, qi halves the chunk and calls the transport again.

## Verification

- `scripts/probe-scaledown.ts`: models (200), summarize (200, envelope parsed,
  outer `stop`), `gateway-parity` (single message preserved; three messages
  dropped "ALPHA" and "bravo", retained "Charlie") — X2 CONFIRMED.
- `test/scaledown-direct.test.ts`: one user message per chunk, no `stream` key,
  4000 clamp, inner `length` -> `stopReason`, mode default/opt-out, ladder
  `[48000, 24000, 16000]`, 429 retry at the same rung, 504 -> merged warning,
  direct `/compact-model test` models+summarize probe, status route lines.
- Existing 383-test suite (including ADR-0011 gateway/blocked behaviour with
  `QI_SCALEDOWN_DIRECT=off`) stays green.
