# ADR 0005: Reconcile qi's `compactionModel` with the extension selection

Status: accepted

## Context

A qi session can have two compaction-model arguments:

1. qi's built-in `compactionModel` setting, read by the host when an extension
   abstains. On `@bramburn/qi-coding-agent` 0.85.2 the setting is the top-level
   `compactionModel` key, shaped as `{ provider, modelId }`, and is reachable
   through the exported `SettingsManager` (`create()` + `getCompactionModel()`).
   It is not present on `ExtensionContext` or on
   `event.preparation.settings`.
2. This extension's selection: in-session choice, then `QI_COMPACT_MODEL`, then
   its own state file.

Before this ADR the two arguments never met. The extension intercepted whenever
it had a selection, even when that selection named exactly the same model as
qi's setting. That is strictly worse than abstaining: an extension cannot pass
`replayPrefix`, so agreeing arguments lost the host optimisation. A stale state
file also silently defeated a setting the user had chosen in qi's own config,
with no notice and no record. `/compact-model status` reported only the
extension argument, so the user could not tell why a model was effective.

## Decision

Add one decision function, `src/effective.ts`, that consumes both arguments and
returns either `abstain` or `use`:

- Extension precedence remains session, then `QI_COMPACT_MODEL`, then state.
- If the resolved extension selection equals qi's setting, abstain with reason
  `matches-host`. The host performs compaction unchanged, preserving
  `replayPrefix`, host credentials, and future host behaviour.
- If the two disagree, use the extension selection and emit one advisory per
  session. The advisory names the effective ref and explains
  `/compact-model host`.
- If the extension has no resolvable selection, abstain; qi's setting (or the
  session model when it is absent) is effective.
- `/compact-model host` clears both the in-session and persisted selection and
  reports what qi will now use.
- `/compact-model status` reports both arguments, the extension source, and the
  effective winner. `/compact-model test` probes the effective model.
- The extension never writes qi settings. `src/host-setting.ts` is the only file
  that knows the host setting's shape; it reads through the documented
  `SettingsManager` and degrades to `undefined` on anything unexpected.

## Consequences

- Host-only behaviour is preserved whenever the two arguments agree or the
  extension has no selection.
- A genuine override is no longer silent, but it is also not noisy: the advisory
  is stored on the per-session state and shown once.
- `status` becomes the single place to see both arguments and the winner.
- `/compact-model host` is an explicit "defer to qi" verb that reports the
  resulting effective model.
- Reading the host setting adds one `SettingsManager.create()` call per
  compaction, which the host itself uses to read settings.
- The extension-owned state schema does not change. It remains `version: 1`;
  `src/config.ts` is untouched, so no state migration is required.
- No qi settings migration and no new qi settings key. Writing qi settings
  remains forbidden by ADR 0001.

## Alternatives considered

- **Always let the extension win.** Rejected: it is the silent-override defect
  this ADR fixes and it loses `replayPrefix` when both arguments agree.
- **Always defer to qi.** Rejected: it removes `/compact-model`, the
  `QI_COMPACT_MODEL` headless override, and the extension's own picker.
- **Migrate users' extension selections into qi's settings.** Rejected:
  ADR 0001 forbids writing qi's settings, and a migration would create a second
  source of truth during the transition.
- **Read the setting from a hidden field on `ExtensionContext`.** Rejected: no
  such public field exists on 0.85.2. The exported `SettingsManager` is the
  documented accessor.

## Compliance

- No file under the qi monorepo is modified.
- Only documented exports of `@bramburn/qi-coding-agent` are imported.
- The extension does not persist a summary the host would reject.
- R-SUMMODEL-016, R-SUMMODEL-017, and R-SUMMODEL-018 define the behaviour and
  are verified by `test/effective.test.ts`, `test/host-setting.test.ts`,
  `test/summarise.test.ts`, and `test/command.test.ts`.