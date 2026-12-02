# ADR 0007: Runtime-agnostic, durable selection persistence

Status: accepted

## Context

The extension used `Bun.file` / `Bun.write` through a local shim (`src/bun.ts`)
and threw `"qi-compact-summariser requires the Bun runtime"` when `Bun` was
absent. Two problems followed:

1. `package.json` declares `"engines": { "node": ">=22.19.0" }`, but persistence
   could not work under Node.
2. `Bun.write` is not an atomic replace, so a crash mid-write could corrupt the
   state file. A corrupt file also produced no durable recovery path.

In addition, the `/compact-model` selection was only cached in memory for the
lifetime of the extension factory call, so a session that never re-selected
relied entirely on the load path for its persisted choice, and the in-memory
cache and disk could disagree.

## Decision

1. **Use `node:fs/promises`** (`src/storage.ts`) for all state-file I/O. Bun
   implements those APIs natively, so one implementation serves both runtimes.
   `src/bun.ts` is deleted.
2. **Atomic writes**: serialize the full document, write a sibling
   `<path>.tmp-<pid>-<timestamp>`, then `rename` over the target. On failure the
   temp file is removed and the original is left untouched.
3. **Versioned v2 schema**: `{ version: 2, selection: ModelRef | null,
   updatedAt: string }`. Reads are total: malformed JSON, an unknown version, or
   an invalid `selection` shape quarantines the file as
   `<path>.corrupt-<timestamp>` (best effort) and degrades to "no selection".
4. **Lazy v1 → v2 migration at load time**: the real v1 shape
   `{ version: 1, provider, modelId, selectedAt }` is mapped by
   `migrateV1ToV2(raw)`. The original bytes are copied once to `<path>.v1.bak`
   (never overwritten), the v2 document is written atomically, and the load
   result reports `migratedFrom: 1`. A v2 file is never rewritten on load.
5. **Write-through session cache**: `session_start` hydrates `session.selection`
   from disk; every selection change (`/compact-model <ref>`, picker confirm,
   `host`, `clear`/`reset`) awaits the save before reporting success. A failed
   save keeps the in-memory selection for that session and warns once.
6. **Explicit operator entry point**: `bun run migrate-state` calls
   `runStateMigration(path)` and reports `missing` / `already-v2` / `migrated` /
   `quarantined`. It is safe to re-run.

## Migration workflow (hard rule)

No migration may touch real user state from a feature worktree. Development and
tests point `QI_CODING_AGENT_DIR` (or an explicit path) at temporary fixtures.
The one-time explicit run happens **only after merge, in the main checkout**:

```bash
bun run migrate-state
```

## Consequences

- Persistence works identically under Bun and Node ≥ 22.19; `engines` stays as
  declared.
- Writes are crash-safe: the previous document survives a failed replacement.
- One schema migration (v1 → v2), executed lazily on first load or explicitly via
  `bun run migrate-state` after merge.
- Users gain two artifacts: `state.json.v1.bak` (original v1 bytes) and
  `state.json.corrupt-<timestamp>` (quarantined invalid documents). Both live
  beside `state.json` in the extension directory and are removed with it.
- A v2 file is readable by this version only; older extension builds treat it as
  an unsupported version and ignore it. The backup preserves the v1 original.
- No compaction semantics change: precedence (ADR-0005), the single-flight
  guard (ADR-0006), the truncation guard, and picker behaviour (ADR-0003/0004)
  are untouched.

## Alternatives considered

- **Keep `Bun.write` plus `node:fs` rename.** Rejected: the write itself is
  non-atomic, and persistence stays runtime-locked.
- **Runtime detection with separate Bun and Node paths.** Rejected: two
  implementations to keep in sync for no benefit, since `node:fs/promises` is
  native in Bun.
- **Store the selection in qi's settings.** Rejected: ADR-0001 forbids writing
  qi settings, and ADR-0005 makes qi's `compactionModel` a separate argument.
- **Migrate the file location as well as the schema.** Rejected: changing
  location and schema in one step doubles the failure surface; the existing
  `<agentDir>/extensions/qi-compact-summariser/state.json` path is kept.
- **Eager migration in the extension factory.** Rejected: it would touch user
  state on every load and cannot be gated on merge.

## Compliance

- No file under the qi monorepo is modified.
- Only documented exports of `@bramburn/qi-coding-agent` are imported.
- Escape/cancel in a picker never writes state.
- A truncated summary is never persisted.
- Verified by `test/storage.test.ts`, `test/config-migration.test.ts`,
  `test/config.test.ts`, `test/session-hydration.test.ts`,
  `test/command-persist-failure.test.ts`, and the existing command/summarise
  suites. Storage and migration tests also pass under plain Node.