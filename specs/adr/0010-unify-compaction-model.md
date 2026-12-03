# ADR-0010: Unify compaction-model selection under qi's `compactionModel` setting

## Status

accepted (owner-authorized; supersedes ADR-0005's read-only rule for one key)

## Context

Two persisted arguments define which model summarises compaction context:

1. qi's built-in `compactionModel` setting, read by the host when the extension
   abstains;
2. this extension's own `selection` in `state.json`, written by
   `/compact-model`.

ADR-0005 reconciled them read-only: the extension abstained when its selection
equalled qi's setting, and showed an advisory when it overrode a different one.
That kept two arguments, two precedence chains (session > env > state for the
extension, global settings for qi), and a stale extension state file could
shadow a user's qi setting indefinitely.

The repository owner has decided to unify them. This ADR records the
authorization to write exactly one qi settings key, which ADR-0001 and ADR-0005
otherwise forbid.

## Decision

### Single source of truth

qi's `compactionModel` (a global settings key) is the only persisted argument.

- `/compact-model <ref>` validates the model against the registry and then
  writes the setting through the documented `SettingsManager` API.
- `/compact-model host` / `clear` / `reset` clear the setting, restoring the
  host default (each session's own model).
- `/compact-model status` reports the persisted setting, the transient
  `QI_COMPACT_MODEL` env override, any volatile fallback, and the effective
  winner.
- The extension's persisted `selection` is retired (state v4).
  `session.selection` survives only as a volatile fallback when a settings write
  fails: one warning, never persisted, dies with the session.

### Write path (G1 findings against 0.85.2)

`SettingsManager` is exported from `@bramburn/qi-coding-agent` and documents:

- `getCompactionModel(): { provider, modelId } | undefined`;
- `setCompactionModel(model | undefined): void` — **global-only**, writing
  `<agentDir>/settings.json`;
- `flush(): Promise<void>` and `drainErrors(): SettingsError[]`.

`setCompactionModel` mutates the in-memory global settings and enqueues a
locked, synchronous file write. It never throws for I/O failures; errors are
recorded and exposed through `drainErrors()`. A pre-existing global settings
load error also makes the write a silent no-op. The writer therefore:

1. drains pre-existing errors (a corrupt settings file cannot be written);
2. calls `setCompactionModel`;
3. awaits `flush()`;
4. drains again and reports any global error as a failure.

No qi-monorepo code is changed. No settings file is hand-edited.

### Read freshness (G2 findings)

The host calls `getCompactionModel()` per summarisation request, but reads its
own in-memory `SettingsManager` snapshot. `SettingsManager.create()` instances
load the file at construction; there is no watcher. A write from a separate
instance therefore lands on disk immediately but is **not** observed by a
running host session until `settingsManager.reload()` (host `/reload`,
`ctx.reload()`, session replacement) or a restart.

The extension itself always reads a fresh instance, so `status` and the
interception decision reflect a write immediately. This asymmetry is documented
in the README and in the success message; the extension does not force a
reload.

### Effective precedence

`volatile write-failure fallback > QI_COMPACT_MODEL env > qi compactionModel
setting > session model`.

### Interception rule

Replaces abstain-on-equality:

- a volatile fallback or a resolvable `QI_COMPACT_MODEL` override is used by the
  extension (one advisory when it differs from the qi setting);
- a qi setting that resolves to a ScaleDown adapter model is intercepted by the
  extension so the adapter (ADR-0009) shapes the request — the host cannot call
  ScaleDown safely because it sends tool messages and receives a permanent 400;
- otherwise the extension **always abstains**; the host owns compaction with its
  own credentials, model choice, and `replayPrefix`.

Cost: for ScaleDown in the qi setting, the host's `replayPrefix` optimisation is
bypassed because the extension makes the single `compact()` call. That is the
same trade-off ADR-0009 already accepts for ScaleDown.

Capability-blocked refs still produce one advisory when they appear in the qi
setting, then abstain.

### Import migration v3 -> v4

Lazy on load and in the merge-gated script:

- v3 `selection` present, qi setting absent: import the selection into the qi
  setting (the one automatic write), then write v4 with `selection: null`.
- v3 `selection` present, qi setting present: qi wins; never overwrite an
  existing user setting. Discard the extension selection and notify once.
- Byte-identical `state.json.v3.bak`; corrupt files quarantined; idempotent;
  `proactiveThreshold` carried over.
- v4 shape: `{ version: 4, selection: null, proactiveThreshold?, updatedAt }`.
  `selection` is kept in the schema as a strict `null` so old files remain
  detectable and v4 readers are total.
- If the settings write fails, the v3 file is left untouched, the problem is
  reported, and the import retries on the next load. The v3 selection is used
  as a volatile fallback for that session so it is never lost.

## Consequences

- `/compact-model` now affects every session on the machine (the setting is
  global). The success message and README say so.
- Running sessions may keep the previous setting until `/reload` or restart
  (G2).
- A failed settings write degrades to a session-only override rather than a
  persisted one; the user is told once.
- The extension no longer writes `selection` to its state file. State v4 is a
  migration and threshold carrier only.
- Rollback past the import must clear qi's `compactionModel` manually (global
  `settings.json`), in addition to restoring the state backup.

## Alternatives rejected

- **Keep dual state with better advisories** — the status quo the owner
  rejected; it still has two writers and two precedence chains.
- **Extension state as source of truth with qi mirroring** — still two writers,
  and qi's own `/settings` could overwrite the mirror.
- **Hand-edit `settings.json`** — undocumented, bypasses locking and validation,
  and violates ADR-0001's host-owned-settings boundary.
- **Force `ctx.reload()` after every selection** — reloads every extension,
  skill, and prompt mid-command; surprising and heavier than a documented
  restart caveat.