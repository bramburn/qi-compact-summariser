import type { Api, Model } from "@bramburn/qi-ai";
import { initTheme, type ModelRegistry, ModelSelectorComponent } from "@bramburn/qi-coding-agent";
import type { Component, TUI } from "@bramburn/qi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
	canUseHostModelPicker,
	type HostSelectorArgs,
	openHostModelPicker,
	resolveModelRuntime,
} from "../src/host-picker.ts";
import { fakeContext, fakeModel } from "./helpers.ts";

/**
 * These tests use the REAL `ModelSelectorComponent` from the installed host, so they
 * pin the thing the user actually sees: `/compact-model` renders qi's `/model` picker.
 */

const summariser = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });
const other = fakeModel("cheap-provider", "small-output", { maxTokens: 4_000 });

function fakeRuntime(models: Model<Api>[]) {
	return {
		getAvailableSnapshot: () => models,
		getModel: (provider: string, id: string) =>
			models.find((model) => model.provider === provider && model.id === id),
		getError: () => undefined,
		refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
	};
}

function fakeTui(): TUI {
	return {
		requestRender: () => {},
		requestImmediateRender: () => {},
		setFocus: () => {},
		height: 40,
		width: 120,
		on: () => () => {},
	} as unknown as TUI;
}

function contextWith(models: Model<Api>[], options: { runtime?: unknown } = {}) {
	const runtime = "runtime" in options ? options.runtime : fakeRuntime(models);
	const registry = { runtime } as unknown as ModelRegistry;
	const context = fakeContext({ modelRegistry: registry, model: models[0] });
	return context;
}

/** Capture the component the host slot is given, resolving through `done`. */
function installDriver(context: ReturnType<typeof fakeContext>) {
	let component: (Component & { dispose?(): void }) | undefined;
	(context.ctx.ui as unknown as { custom: unknown }).custom = (factory: unknown) =>
		new Promise((resolve) => {
			const create = factory as (
				tui: TUI,
				theme: unknown,
				keybindings: unknown,
				done: (result: Model<Api> | undefined) => void,
			) => Component & { dispose?(): void };
			component = create(fakeTui(), {}, {}, (result) => resolve(result));
		});
	return () => component as ModelSelectorComponent | undefined;
}

beforeAll(() => {
	// The host selector renders themed text; the real host initialises this at startup.
	initTheme("dark", false);
});

describe("resolveModelRuntime", () => {
	it("prefers a public accessor when the host adds one", () => {
		const runtime = fakeRuntime([]);
		const registry = { getRuntime: () => runtime, runtime: fakeRuntime([]) } as unknown as ModelRegistry;
		expect(resolveModelRuntime(registry)).toBe(runtime);
	});

	it("falls back to the field the registry already holds", () => {
		const runtime = fakeRuntime([]);
		const registry = { runtime } as unknown as ModelRegistry;
		expect(resolveModelRuntime(registry)).toBe(runtime);
	});

	it("returns undefined when the host exposes neither", () => {
		expect(resolveModelRuntime({} as unknown as ModelRegistry)).toBeUndefined();
	});
});

describe("canUseHostModelPicker", () => {
	it("is false without a custom component slot", () => {
		const context = contextWith([summariser]);
		delete (context.ctx.ui as unknown as { custom?: unknown }).custom;
		expect(canUseHostModelPicker(context.ctx as never)).toBe(false);
	});

	it("is false without a reachable runtime", () => {
		const context = contextWith([summariser], { runtime: undefined });
		installDriver(context);
		expect(canUseHostModelPicker(context.ctx as never)).toBe(false);
	});

	it("is true with both", () => {
		const context = contextWith([summariser]);
		installDriver(context);
		expect(canUseHostModelPicker(context.ctx as never)).toBe(true);
	});
});

describe("openHostModelPicker wiring", () => {
	it("builds the host selector with the session header write disabled", async () => {
		const context = contextWith([summariser]);
		installDriver(context);
		const seen: HostSelectorArgs[] = [];

		const run = openHostModelPicker(context.ctx as never, "  big-output  ", (args) => {
			seen.push(args);
			return { render: () => [], invalidate: () => {} } as Component;
		});
		// Resolve the pick so the promise settles.
		seen[0]!.onSelect(summariser);
		await expect(run).resolves.toBe(summariser);

		expect(seen).toHaveLength(1);
		expect(seen[0]!.skipHeaderWrite).toBe(true);
		expect(seen[0]!.scopedModels).toEqual([]);
		expect(seen[0]!.initialSearchInput).toBe("big-output");
		expect(seen[0]!.currentModel).toBe(summariser);
	});

	it("omits the prefill for an empty or blank query", async () => {
		const context = contextWith([summariser]);
		installDriver(context);
		const seen: HostSelectorArgs[] = [];

		const run = openHostModelPicker(context.ctx as never, "   ", (args) => {
			seen.push(args);
			return { render: () => [], invalidate: () => {} } as Component;
		});
		seen[0]!.onCancel();
		await expect(run).resolves.toBeUndefined();
		expect(seen[0]!.initialSearchInput).toBeUndefined();
	});

	it("throws when no runtime is reachable, so callers can fall back", async () => {
		const context = contextWith([summariser], { runtime: undefined });
		installDriver(context);
		await expect(openHostModelPicker(context.ctx as never, "")).rejects.toThrow(/runtime/);
	});

	it("throws when the host has no custom component slot", async () => {
		const context = contextWith([summariser]);
		delete (context.ctx.ui as unknown as { custom?: unknown }).custom;
		await expect(openHostModelPicker(context.ctx as never, "")).rejects.toThrow(/custom/);
	});
});

describe("openHostModelPicker against the real host selector", () => {
	it("renders qi's model selector chrome and pre-fills the query", async () => {
		const context = contextWith([summariser, other]);
		const driver = installDriver(context);

		const run = openHostModelPicker(context.ctx as never, "big-output");
		const selector = driver();
		expect(selector).toBeInstanceOf(ModelSelectorComponent);
		expect(selector!.getSearchInput().getValue()).toBe("big-output");

		const rows = selector!.render(120).join("\n");
		expect(rows).toContain("Only showing models from configured providers");
		expect(rows).toContain("big-output");

		selector!.handleInput("\x1b");
		await expect(run).resolves.toBeUndefined();
	});

	it("resolves the highlighted model on Enter without touching the session header", async () => {
		const context = contextWith([summariser, other]);
		(context.ctx as unknown as { sessionManager: unknown }).sessionManager = {
			setSessionDefault: () => {
				throw new Error("the summariser picker must not write the session header");
			},
		};
		const driver = installDriver(context);

		const run = openHostModelPicker(context.ctx as never, "");
		const selector = driver();
		// The current model sorts first, so step down to the other one.
		selector!.handleInput("\x1b[B");
		selector!.handleInput("\r");

		await expect(run).resolves.toBe(other);
	});

	it("resolves undefined on Escape", async () => {
		const context = contextWith([summariser, other]);
		const driver = installDriver(context);

		const run = openHostModelPicker(context.ctx as never, "");
		driver()!.handleInput("\x1b");
		await expect(run).resolves.toBeUndefined();
	});
});
