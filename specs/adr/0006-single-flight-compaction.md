# ADR 0006: Single-flight compaction guard

Status: accepted

## Context

qi can start a background compaction from the context threshold while the user
runs `/compact` at the same time. Both paths emit `session_before_compact`, so
this extension receives two concurrent invocations. Before this ADR each
invocation called the host's `compact()` independently, producing two large
parallel summarisation requests against the same provider. Overloaded endpoints
answer both with `error code: 504`, and the user sees a cascade of
`Compaction failed: Summarization failed: error code: 504` warnings.

R-SUMMODEL-006 forbids retry, chunking, and budget logic in the extension, so
the fix cannot be retrying the 504. It also cannot be "return `undefined` for
duplicates": `undefined` is the extension's fallback signal, which makes the
host run its own summarisation immediately and therefore doubles provider load
instead of reducing it. That would reproduce the exact bug.

## Decision

Add an in-memory, per-session single-flight guard in `src/inflight.ts`, integrated
into `src/summarise.ts` after the abstain and reconciliation checks:

- A flight carries a preparation key, a promise that always resolves (never
  rejects), and a duplicate-notification flag.
- Same key while a flight is active: await the running promise and return its
  result as `{ compaction }`. No second `compact()` call.
- Different key while a flight is active: await the running promise, then start
  the new flight. Calls are serialised.
- The first duplicate of a flight emits one info notification; later duplicates
  of the same flight stay silent.
- A failed host call resolves the flight to `undefined` for every waiter, clears
  the flight only if it is still the current one, and emits exactly one warning.
  Transient provider errors (502/503/504, timeout, connection reset) get a
  warning that names the provider timeout, says qi's built-in compaction takes
  over, and suggests `/compact-model test` or a faster model.
- All state is in-memory. Nothing is persisted, so the state-file schema stays
  `version: 1` and no migration is needed.

## Consequences

- Concurrent extension compactions no longer run in parallel, removing the
  duplicate provider load that caused the 504 storm.
- Coalesced duplicates reuse the running summary, so the user still gets a
  compaction result instead of a fallback.
- The guard is inert while the extension abstains (no selection, or a selection
  equal to qi's `compactionModel`). In those cases the host owns compaction and
  the extension cannot observe or deduplicate host-side calls. This is a
  documented limitation: fixing it needs a qi-core change, which ADR 0001
  forbids for this repository.
- No retry logic is added; R-SUMMODEL-006 is respected. Serialisation is
  concurrency control, not retry.
- The hook still never throws, still emits at most one warning per failure, and
  still returns `undefined` on failure so built-in compaction runs.

## Alternatives considered

- **Time-based debounce window.** Rejected: racy (a duplicate can arrive just
  outside the window) and it delays legitimate compactions started right after
  the previous one.
- **Retry with backoff on 504.** Rejected: violates R-SUMMODEL-006 and adds more
  load to an already overloaded endpoint.
- **Return `undefined` for duplicates.** Rejected: it triggers the host's
  built-in summarisation, doubling provider load - the original bug.
- **Persist flight state so it survives reloads.** Rejected: a flight is a live
  promise; persisting it is meaningless, and persistence would force a state
  migration for no benefit.

## Compliance

- No file under the qi monorepo is modified.
- Only documented exports of `@bramburn/qi-coding-agent` are imported.
- No retry, chunking, or budget logic is added.
- R-SUMMODEL-019, R-SUMMODEL-020, and R-SUMMODEL-021 define the behaviour and
  are verified by `test/inflight.test.ts` and
  `test/summarise-concurrency.test.ts`.