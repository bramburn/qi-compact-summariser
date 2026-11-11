/**
 * Host `/model` selector reuse.
 *
 * The TUI picker for `/compact-model` is qi's own `ModelSelectorComponent` - the
 * same component `/model`, the settings "New session model" submenu and the
 * settings "Compaction model" submenu render. Reusing it means identical chrome,
 * identical ranking, identical search semantics and identical availability
 * filtering, with nothing to keep in sync.
 *
 * Two host inputs are not on `ExtensionContext`:
 *
 * - `ModelRuntime`, which the selector reads for its snapshot and catalog refresh.
 *   `ModelRegistry` wraps it; `resolveModelRuntime` prefers a public accessor when a
 *   host adds one and otherwise reads the field the registry already holds.
 * - a writable `SessionManager`. Extensions get `ReadonlySessionManager`. That is safe
 *   here because `skipHeaderWrite: true` is passed, and the selector only touches the
 *   session manager inside the `!skipHeaderWrite` branch.
 *
 * Non-TUI hosts and hosts whose registry exposes no runtime fall back to the
 * extension's own pickers; see specs/adr/0003-picker-search-strategy.md.
 */

import type { Api, Model } from "@bramburn/qi-ai";
import {
	type ExtensionCommandContext,
	type ModelRegistry,
	type ModelRuntime,
	ModelSelectorComponent,
	type SessionManager,
} from "@bramburn/qi-coding-agent";
import type { Component, TUI } from "@bramburn/qi-tui";

/**
 * Registry shapes across host versions: a public accessor when present, else the field
 * the registry already holds. Not an intersection with `ModelRegistry` - that type keeps
 * `runtime` private, and intersecting with a private member collapses to `never`.
 */
interface RuntimeBearingRegistry {
	getRuntime?: () => ModelRuntime | undefined;
	runtime?: ModelRuntime;
}

/** The runtime behind a registry, or `undefined` when the host does not expose one. */
export function resolveModelRuntime(registry: ModelRegistry): ModelRuntime | undefined {
	const source = registry as unknown as RuntimeBearingRegistry;
	if (typeof source.getRuntime === "function") {
		const runtime = source.getRuntime();
		if (runtime) return runtime;
	}
	return source.runtime;
}

/** One entry of the selector's scoped-model list; empty for `/compact-model`. */
export interface ScopedModelItem {
	model: Model<Api>;
	thinkingLevel?: string;
}

/** Everything the host selector is constructed from, so the wiring itself is testable. */
export interface HostSelectorArgs {
	tui: TUI;
	currentModel: Model<Api> | undefined;
	sessionManager: SessionManager;
	modelRuntime: ModelRuntime;
	scopedModels: readonly ScopedModelItem[];
	onSelect: (model: Model<Api>) => void;
	onCancel: () => void;
	initialSearchInput: string | undefined;
	skipHeaderWrite: boolean;
}

export type HostSelectorFactory = (args: HostSelectorArgs) => Component & { dispose?(): void };

/** Default factory: qi's real selector, argument order matching the host constructor. */
export const createHostModelSelector: HostSelectorFactory = (args) =>
	new ModelSelectorComponent(
		args.tui,
		args.currentModel,
		args.sessionManager,
		args.modelRuntime,
		args.scopedModels,
		args.onSelect,
		args.onCancel,
		args.initialSearchInput,
		args.skipHeaderWrite,
	);

/**
 * Whether the host selector can be used at all. Synchronous, so callers can skip the
 * attempt without yielding a microtask when it is bound to fail.
 */
export function canUseHostModelPicker(ctx: ExtensionCommandContext): boolean {
	return typeof ctx.ui.custom === "function" && resolveModelRuntime(ctx.modelRegistry) !== undefined;
}

/**
 * Open qi's model selector through the host custom-component slot.
 *
 * Resolves with the picked model, or `undefined` when the user cancelled. Throws when
 * the host cannot provide the selector (no custom slot, no reachable runtime), which
 * callers treat as "fall back".
 *
 * `initialQuery` pre-fills the search box, exactly like `/model <query>`.
 */
export async function openHostModelPicker(
	ctx: ExtensionCommandContext,
	initialQuery: string,
	createSelector: HostSelectorFactory = createHostModelSelector,
): Promise<Model<Api> | undefined> {
	if (typeof ctx.ui.custom !== "function") {
		throw new Error("host exposes no custom component slot");
	}

	const runtime = resolveModelRuntime(ctx.modelRegistry);
	if (!runtime) {
		throw new Error("host model runtime is not reachable from the model registry");
	}

	const query = initialQuery.trim();

	return ctx.ui.custom<Model<Api> | undefined>((tui, _theme, _keybindings, done) =>
		createSelector({
			tui,
			currentModel: ctx.model,
			// Safe cast: `skipHeaderWrite` keeps the selector off the only mutating call.
			sessionManager: ctx.sessionManager as unknown as SessionManager,
			modelRuntime: runtime,
			scopedModels: [],
			onSelect: (model) => done(model),
			onCancel: () => done(undefined),
			initialSearchInput: query.length > 0 ? query : undefined,
			skipHeaderWrite: true,
		}),
	);
}
