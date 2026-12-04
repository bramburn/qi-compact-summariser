# ADR-0012: Abort cancels the host run

Status: accepted

Date: 2026-12-07

Related: ADR-0001 (standalone extension, no host edits), ADR-0006/0008
(single-flight and proactive flights), ADR-0010 (host-owned abstention),
ADR-0011 (session-model fallback).

## Context

Manual `/compact` aborts any in-flight background or proactive compaction
before starting its own run. When the summarisation request's `AbortSignal`
fires, fetch/undici rejects with `Error("Summarization failed: The operation
was aborted.")`. qi's manual and background compaction catches classify aborts
only by shape: `message === "Compaction cancelled"` or
`error.name === "AbortError"`. The wrapped fetch rejection matches neither, so
the host reports `compaction_end { aborted: false,
errorMessage: "Compaction failed: Summarization failed: The operation was
aborted." }` and the user sees the failure warning.

The extension made this worse. `handleSessionBeforeCompact()` returned
`undefined` at every abort observation point. The host reads `undefined` as
"abstain" and runs its own summarisation with the same already-aborted
`event.signal`, guaranteeing the wrapped-abort rejection and the warning. The
flight guard also collapsed owner-abort, waiter-abort, and owner-rejection into
the same `undefined` result, so callers could not choose "cancel silently" from
"retry fresh".

## Decision

1. **`{ cancel: true }` terminates the host run on every observed abort.** At
   entry, adapter call, session-model fallback, dead-flight wait, and coalesced
   wait, the handler returns the documented cancellation result. qi maps it to
   `Error("Compaction cancelled")`, which its catch classifies as
   `aborted: true` with `errorMessage: undefined` — silent on every host
   version, with no host-fallback call on a dead signal. Pre-call abstention
   (no interception, host-owned setting, blocked ref) still returns `undefined`.
2. **Abort detection is total over wrapped errors.** `isAbortError()` walks the
   cause chain (cycle-safe), recognises `AbortError` /
   `CompactionAbortedError` names, `aborted` / `ABORT_ERR` codes, and abort
   message shapes. The taxonomy routes abort through it, and abort wins over
   transient/capability matching.
3. **Flights return typed outcomes.** `awaitFlightOutcome()` distinguishes
   `resolved`, `aborted`, and `failed`. A live waiter whose owner aborted drops
   the dead flight and issues a fresh call; only a waiter whose own signal
   fired cancels. `awaitFlight()` remains as a compatibility wrapper.
4. **Proactive errors are silent where the host is silent.** `ctx.compact`'s
   `onError` treats abort-shaped errors and the host's typed-skip messages as
   no-ops. An aborted watcher flight is cleared so it cannot poison later
   compactions.

## Alternatives rejected

- **Return `undefined` after an abort and hope the host classifies it.** The
  host then summarises again with a dead signal and reports a failure. This is
  the incident being fixed.
- **Rethrow the raw abort.** The host recognises only its own
  `"Compaction cancelled"` string or an `AbortError` name. A wrapped provider
  abort would still be misclassified as a failure.
- **Patch qi's catch blocks.** ADR-0001 forbids modifying the host from this
  repository.

## Consequences

- Interception-path aborts are silent end to end. Non-abort failures keep
  their existing warnings and fallback (R-SUMMODEL-009, R-SUMMODEL-021).
- When the extension abstains entirely (healthy non-adapter
  `compactionModel`, ADR-0010), a superseded host-owned background run can
  still surface the host's own misclassified-abort warning. That is a qi-core
  bug and cannot be suppressed from an extension; it is documented as a known
  limitation.
- No state or schema change: state remains v4.