# ADR-0014: Supersede-safe background compaction

Status: accepted

Date: 2026-12-18

Amends: R-SUMMODEL-022 (proactive trigger gains supersede gates)

Related: ADR-0001 (standalone extension, no host edits), ADR-0006
(single-flight guard), ADR-0008 (proactive threshold and turn gate), ADR-0012
(abort cancels the host run), R-SUMMODEL-009/025/036.

## Context

A long session at high context usage produced a repeating cycle: "Background
compaction discarded", a fresh summary start, and finally a failed compaction.

Verified against qi 0.85.2
(`dist/core/agent-session.js`, `dist/modes/interactive/interactive-mode.js`):

1. `compactInBackground()` and blocking `compact()` both open with
   `_abortBackgroundCompaction()`. Any new compaction request therefore
   **discards** a running background summarisation and settles it as
   `undefined`. Blocking `compact()` additionally does `await this.abort()`,
   which kills the live turn (the host tool layer then throws
   `Error("Operation aborted")` from `dist/core/tools/{edit,find}.js`).
2. The host's own `_startThresholdBackgroundCompaction()` refuses to
   double-launch when `_backgroundCompaction` or `_pendingBackgroundCompaction`
   is set. The extension cannot see either field: `ExtensionContext` exposes no
   background-compaction state.
3. The extension's proactive watcher (`handleTurnEnd`, ADR-0008) therefore
   re-triggered `ctx.compact({ background: true })` at the next `turn_end`
   while a summariser call was still in flight. `compactInBackground()` threw
   that work away and started a new ~180k-token summarisation.
4. Each discard makes `awaitFlightOutcome()` report `aborted` to a waiter whose
   own signal is live, so `inflight.ts` drops the dead flight and re-issues a
   full host `compact()` call (ADR-0012 AC5). The partial work is wasted and
   the same window is re-raced until one compaction fails.
5. A bare `Operation aborted` abort message was not explicitly represented in
   the pinned abort taxonomy, and `isAbortError()` skipped non-`Error`
   rejections entirely, so a structured abort could leak into the error
   channel (R-SUMMODEL-009/036).

**Pin-down verdict (mandatory §2 step): Branch B for the red box, with the
discard line fixed here.** In the installed host:

- `handleCompactCommand()` (interactive `/compact`) calls
  `session.compactInBackground()`, which never aborts the turn. The
  interactive `compaction_end` renderer shows `Background compaction discarded`
  (status) for an aborted background run and `Compaction cancelled` (error) for
  an aborted *blocking* manual run; it never renders `Operation aborted`.
- Every `Operation aborted` string in the installed package
  (`dist/core/tools/edit.js:206`, `dist/core/tools/find.js`) is a **tool
  execution** rejection raised when the tool's abort signal fires, i.e. when
  the host turn itself was aborted. The only host path that aborts a live turn
  for compaction is blocking `compact()` (`await this.abort()`).
- This extension never calls blocking compaction: the sole `ctx.compact(` call
  site is `src/proactive.ts` and it passes `background: true`.

So the red `Operation aborted` block over an in-flight tool is host-designed
turn-abort behaviour (blocking compaction via RPC/SDK callers, or a user
abort), not something this repository can prevent. The extension-fixable part
of the cycle is the self-inflicted discard chain, which is what this ADR
addresses. README documents the distinction.

## Decision

1. **Flight-aware, cooldowned proactive trigger.** `handleTurnEnd` is inert
   (silently, no notification) while `session.flight` is defined, while
   `session.proactiveWait` is defined, and while
   `Date.now() - session.lastSupersedeAt < SUPERSEDE_COOLDOWN_MS` (60s). All
   pre-existing inert conditions are unchanged.
2. **Supersede is recorded and announced once.** `SummariserSession` gains
   in-memory `lastSupersedeAt` (cooldown) and `supersedeNotifiedAt` (burst
   suppression); neither is persisted. The waiter branch that drops a
   dead-owner flight (ADR-0012 AC5) sets `lastSupersedeAt` and emits at most one
   `info` line per burst: "Previous background summary was superseded by a
   newer compaction request; re-summarising." The re-issue remains exactly one
   host `compact()` call. `handleProactiveCompactError` also starts the cooldown
   when an abort-shaped error arrives while our flight was live.
3. **Abort taxonomy hardened.** `isAbortError()` recognises
   `Operation aborted`, `Operation was aborted`, and
   `This operation was aborted`, plus structured non-`Error` rejections that
   carry `name`/`code`/`message`, while preserving cause-chain walking and the
   existing classification order (abort, capability, billing, request, length,
   transient, other).
4. **User-initiated aborts stay invisible.** A waiter or entry signal abort
   sets no cooldown and emits nothing (R-SUMMODEL-009/036).

## Consequences

- Background compaction no longer destroys its own replacement: after a
  supersede the trigger waits for the replacement summary instead of
  re-requesting the same work.
- A supersede reads as one informational line rather than looking like a
  failure, and abort-shaped outcomes can no longer reach the error channel.
- The extension cannot observe or prevent a host-side supersede caused by qi's
  own threshold/overflow auto-compaction while a proactive summary is running;
  the cooldown bounds the cost to one discarded summary plus one replacement.
- No state-schema change: both fields are volatile, so state stays v4 and no
  migration is required.

## Alternatives rejected

- **Patch qi core to expose background state or coalesce the proactive call.**
  Violates ADR-0001 and the read-only-reference constraint for this repository.
- **Let the proactive trigger coalesce with the host's background
  compaction.** `ExtensionContext` exposes no background-compaction field, so
  there is nothing to coalesce against.
- **Suppress proactive compaction entirely.** Removes the overflow protection
  that ADR-0008 exists to provide.
- **Retry on abort.** Aborts are cancellations; retrying re-races the same
  window and duplicates summarisation work (R-SUMMODEL-006/009).

## Compliance checklist

- [x] `handleTurnEnd` is inert while a flight is live, while a proactive wait
      is pending, and inside the cooldown; fires after it elapses
      (`test/proactive-supersede.test.ts`).
- [x] The dead-owner waiter sets `lastSupersedeAt`, emits exactly one info
      notice per burst, and issues exactly one fresh `compact()` call.
- [x] A waiter-signal abort sets no cooldown, emits no supersede notice, and
      returns `{ cancel: true }`.
- [x] `handleProactiveCompactError` starts the cooldown only for abort-shaped
      errors received while our flight was live, and never notifies or throws.
- [x] `test/errors.test.ts` pins the bare `Operation aborted` variants and
      structured rejections without changing any transient/capability row.
- [x] `test/abort-cancels-host-run.test.ts` passes unchanged.
- [x] Every `ctx.compact(` call site passes `background: true`.
- [x] `bun run test`, `tsc --noEmit`, and `biome check` pass.
