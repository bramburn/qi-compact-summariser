# ADR 0004: Reuse the host model selector

Status: accepted; amends ADR-0003

## Context

ADR-0003 chose Strategy B: render an extension-owned `ModelPickerComponent`
through `ctx.ui.custom`, mirroring qi's search-text construction and
selection-reset behaviour. It worked, but it was a lookalike: the extension had
to reproduce the border, hint, query line, row layout, ranking and key handling,
and any host change to `/model` left `/compact-model` visibly different.

Two facts changed the trade-off:

- `ModelSelectorComponent` is exported from the `@bramburn/qi-coding-agent`
 package entry (`packages/coding-agent/src/index.ts`), together with
 `ModelRuntime` and `SessionManager`. It is the exact component `/model`, the
 settings "New session model" submenu and the settings "Compaction model"
 submenu construct.
- The component already accepts the two knobs this extension needs:
 `initialSearchInput` (pre-fill, like `/model <query>`) and `skipHeaderWrite`
 (pick a model without rewriting the session header).

The gaps are small and local:

- `ExtensionContext` exposes `modelRegistry`, not the `ModelRuntime` the selector
 reads. `ModelRegistry` holds one privately.
- `ExtensionContext.sessionManager` is a `ReadonlySessionManager`; the selector
 is typed against the writable `SessionManager`. It only mutates the session
 inside the `!skipHeaderWrite` branch.

## Decision

In TUI mode, `/compact-model` renders qi's own `ModelSelectorComponent` through
`ctx.ui.custom`. `src/host-picker.ts` owns the wiring:

- `resolveModelRuntime` prefers a public `registry.getRuntime()` when a host adds
 one and otherwise reads the field the registry already holds.
- Construction passes `skipHeaderWrite: true`, `scopedModels: []`,
 `currentModel: ctx.model` and `initialSearchInput` from the typed query.
- The session manager is cast at the boundary. The cast is sound because
 `skipHeaderWrite` makes the only mutating call unreachable.
- `canUseHostModelPicker` is a synchronous predicate, so callers fall through in
 the same tick when the host cannot supply the selector.

The ADR-0003 fallbacks are retained in order: the extension's own
`ModelPickerComponent` when no runtime is reachable, then the two-level
provider-then-model drill-down when there is no custom-component slot or the
mode is not TUI.

## Consequences

- Chrome, ranking, availability filtering, refresh and key handling are the
 host's, so `/compact-model` and `/model` cannot drift apart.
- No host source is modified, and only documented package exports are imported.
- The runtime lookup reads a private field until a host exposes an accessor.
 `resolveModelRuntime` already prefers `getRuntime()`, so adding one later needs
 no extension change; a rename of the private field degrades to the documented
 fallbacks instead of failing the command.
- The extension's own picker stays compiled and tested as the fallback, so the
 host-selector path is not a single point of failure.
- `MAX_PICKER_OPTIONS` and the output-budget ordering remain meaningful only for
 the fallbacks and tab completion; the host selector uses the host's ordering.

## Alternatives considered

- **Keep the lookalike (ADR-0003 as written)** - no private-field read, but
 permanent visual and behavioural drift from `/model`. Rejected once the host
 component was confirmed exported.
- **Add a search option to `ctx.ui.select` (Strategy A)** - would still require a
 host change and would not reuse the selector's detail panel or catalog
 refresh. Strictly worse than reuse.
- **Deep-import the component from its dist path** - the loader alias map matches
 exact specifiers only. Rejected for the same reason as in ADR-0003.
- **Ask the host for a ready-made picker API** - the right long-term shape, but a
 larger host change than this repository should require. Revisit if
 `ctx.ui.select` ever grows search.

## Compliance

- No qi source is modified by this repository.
- The host selector is opened read-only with respect to the session header.
- Every candidate remains reachable: the host selector lists available models,
 and the fallbacks still reach the full registry.
- Selection still resolves by model identity or index, never by rendered label.