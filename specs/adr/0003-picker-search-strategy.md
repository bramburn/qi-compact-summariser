# ADR 0003: Picker search strategy

Status: accepted; amended by ADR-0004, which reuses the host selector

## Context

`/compact-model` originally opened its picker with
`ctx.ui.select(title, options)`. That primitive renders a static list with no
filter line, so a catalog sorted by output budget buries a specific model and
makes it unreachable by typing.

qi's own `/model` selector renders `ModelSelectorComponent`, which keeps a live
query and re-ranks through `fuzzyFilter` over `getModelSelectorSearchText`
(`packages/coding-agent/src/modes/interactive/components/model-selector.ts`,
`packages/coding-agent/src/modes/interactive/model-search.ts`).

The extension API was inspected (`packages/coding-agent/src/core/extensions/types.ts`):

- `select(title, options, opts?)` accepts only `{ signal, timeout }`. There is
 no search, filter, or per-option search-text argument.
- `custom<T>(factory, options?)` hands the extension
 `(tui, theme, keybindings, done)` and expects a TUI `Component`
 (`render(width)`, `handleInput(data)`, `invalidate()`). It works in TUI mode.
 In RPC mode `custom` is a stub; `select` works there through the JSON dialog
 protocol.

## Decision

Implement Strategy B: render a searchable `ModelPickerComponent` through
`ctx.ui.custom` in TUI mode.

- Search text comes from `src/search.ts`, a local mirror of qi's
 `getModelSelectorSearchText`. The generic `getModelSearchText` is retained for
 parity only and is never used for ranking.
- Ranking uses `fuzzyFilter` from `@bramburn/qi-tui`. It sorts by score and is
 stable, so ties keep `collectCandidates` order (output budget descending, then
 provider, then id).
- Any query change resets the highlight to row 0. The previous index is never
 clamped into the shorter result set (qi regression 7209).
- Escape cancels without touching persisted state.
- Selection is resolved by index, never by rendered label. Labels are not
 unique; the drill-down labels are disambiguated before being offered.

Strategy C (two-level provider-then-model drill-down over plain `ctx.ui.select`)
is retained as the guaranteed floor. It is used when `custom` is unavailable and
is unit-tested without a TUI.

## Consequences

- Behaviour matches qi's `/model` selector without importing a non-exported host
 module. The extension imports only documented exports.
- Cost: two pure functions are mirrored from a non-exported qi module, so they
 can drift if qi changes them. R-SUMMODEL-014 names the source in a comment and
 pins the output in `test/search.test.ts` so drift fails loudly.
- Cost: Strategy B is TUI-only. Headless modes keep the existing informational
 notification, and the drill-down remains available for hosts without `custom`.
- A future qi-side export of the two functions removes the mirror without
 changing this strategy.

## Alternatives considered

- **Strategy A: add a search option to `ctx.ui.select`** - would be the least
 code and best parity, but the current host API has no such option. This is a
 host API change (`packages/coding-agent/src/core/extensions/`), larger than
 this repository's scope. Deferred.
- **Strategy C only: provider-then-model drill-down** - needs no custom
 component and works on every host version, but every selection costs two
 prompts and it cannot filter as the user types. Kept as a fallback, not the
 primary experience.
- **Deep-import `model-search.ts` from the host dist** - not an exported
 subpath; the loader alias map matches exact specifiers only, so it fails at
 runtime and would break on any refactor. Rejected.
- **Use `SettingsList` with `enableSearch`** - available, but it renders its own
 search input and filters `item.label` only, leaving no place for the API suffix
 or a stable index mapping. Rejected in favour of a purpose-built component.

## Compliance

- No file under the qi monorepo is modified by this repository.
- The extension imports only documented exports of `@bramburn/qi-tui` and
 `@bramburn/qi-coding-agent`.
- Search semantics mirror `getModelSelectorSearchText`, not
 `getModelSearchText`.
- Selection resolves by index; no candidate is shadowed by a duplicate label.
- Escape never mutates persisted state; a truncated summary is never persisted.