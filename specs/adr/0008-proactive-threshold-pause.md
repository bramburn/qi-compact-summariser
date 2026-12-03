# ADR 0008: Proactive threshold compaction, turn gate, and recoverable flights

Status: accepted

## Context

A real incident produced this cascade:

```
Error: error code: 504
Warning: Compaction failed: Turn prefix summarization failed: error code: 504
Response was truncated before completion.
Warning: Compaction failed: Summarization failed: The operation was aborted.
Error: Context overflow recovery failed: Summarization failed: 400:
  {"message":"Tool calls and tool messages are not supported","code":400,
   "metadata":{"provider_name":"ScaleDown"}}
```

Then `/compact` appeared to do nothing. Three independent problems:

1. **Flight lifecycle.** ADR-0006 coalesces same-key invocations. A flight
   whose owner was aborted, or whose promise never settled, could hand a dead
   result to every later waiter. The `"default"` fallback key could also
   coalesce unrelated preparations.
2. **Capability mismatch.** The selected summariser (a proxy) rejects
   tool-laden transcripts with a permanent 400. Retrying, or letting overflow
   recovery run with the same model, is a guaranteed dead end.
3. **No early path.** The extension only reacted to `session_before_compact`,
   so nothing started a summary before the host's own threshold (0.8) and
   nothing paused the next turn while a summary was in flight.

## Host capabilities verified (qi 0.85.2)

Read from `@bramburn/qi-coding-agent`'s published `.d.ts` and implementation:

- `ctx.getContextUsage(): { tokens: number | null; contextWindow: number;
  percent: number | null } | undefined` — usable usage source.
- `ctx.compact({ background?, onComplete?, onError? })` — extension-callable
  compaction. `background: true` summarises without aborting the session and
  hot-swaps the result at the next safe boundary.
- `turn_start` / `turn_end` handlers are awaited by the agent loop
  (`AgentSession._emitExtensionEvent`), so a pre-turn await is a real gate.
- `SessionBeforeCompactEvent.reason` is `manual | threshold | overflow`. The
  preparation exposes `isSplitTurn` and `turnPrefixMessages` but the
  "turn prefix summarization" failure happens *inside* one `compact()` call,
  not as a second hook invocation.
- Context-overflow recovery (`_runAutoCompaction`) resolves its model through
  `_getSummarizationRequestAuth`, which honours qi's `compactionModel` setting.
- Background compaction calls `onComplete` only when the summary is applied.
  A result discarded as stale resolves `undefined` with neither callback, and
  background failures do not emit `session_compact_failed`.

## Decision

1. **Proactive trigger** (`src/proactive.ts`, R-SUMMODEL-022). On `turn_end`,
   when an extension selection is effective and usage reaches the threshold
   (default 0.75, `QI_COMPACT_THRESHOLD`, clamped to `[0.5, 0.95]`, `off`
   disables), call `ctx.compact({ background: true })` and notify once per
   5-point growth band. Inert with no selection, when deferring to qi, when the
   ref is capability-blocked, or when disabled.
2. **Turn gate** (R-SUMMODEL-023). On `turn_start`, await the active
   `session.flight` via `awaitFlight`. When a proactive request has just been
   issued, wait a bounded time for the flight to appear (the host resolves auth
   before invoking the hook), then await it.
3. **Capability abstention** (R-SUMMODEL-024). Classify a 4xx tool-message
   rejection as `capability`, block the ref for the session, warn once with the
   fallback and remedies, and return `undefined`. If qi's `compactionModel` is
   the blocked ref, add one advisory about overflow recovery (never write it).
4. **Recoverable flights** (R-SUMMODEL-025). `CompactionFlight` carries
   `ownerSignal` and `kind`. Coalescing requires an equal non-`default` key
   *and* an equal kind; everything else serialises. `awaitFlight` releases on
   owner or waiter abort; an aborted never-settling flight is dropped after a
   250 ms grace.
5. **Bounded waits only.** The gate never waits unbounded for a flight to
   appear (`PROACTIVE_READY_TIMEOUT_MS`), because the host has no callback for
   stale-discarded background results. Once the flight exists, the gate waits
   for the summariser call itself, which the extension owns.
6. **State v3.** `state.json` gains optional `proactiveThreshold`. v2 files
   migrate lazily with a one-time `state.json.v2.bak`; the explicit
   `bun run migrate-state` remains merge-gated (ADR-0007).

## Consequences

- `/compact` after an aborted or hung flight works again instead of coalescing
  into a corpse.
- A tool-incompatible summariser costs one failed call per session, not one
  per compaction.
- Summaries start earlier (0.75 vs the host's 0.8) and the next turn waits for
  the summary that is in flight.
- The extension still cannot intercept the host's internal turn-prefix
  summarisation (ADR-0001), cannot change the host's own
  `compaction.thresholdRatio`, cannot force a completed background result to be
  applied earlier than the host's safe boundary, and cannot write qi's
  `compactionModel` setting (ADR-0005). Those remain qi-core concerns.
- No retry, chunking, or budget logic is introduced (R-SUMMODEL-006).

## Alternatives considered

- **Unbounded gate wait.** Rejected: a stale-discarded background result never
  fires `onComplete`/`onError`, so the gate could hang forever.
- **Reimplementing threshold compaction in the extension.** Rejected: violates
  R-SUMMODEL-006 and ADR-0001; `ctx.compact()` is the documented seam.
- **Never clearing a capability block.** Rejected: a user who fixes provider
  configuration must be able to retry without restarting the session.