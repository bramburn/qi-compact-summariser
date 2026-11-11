import type { Api, Model } from "@bramburn/qi-ai";
import type { ExtensionCommandContext } from "@bramburn/qi-coding-agent";
import { initTheme, type ModelRegistry, ModelSelectorComponent } from "@bramburn/qi-coding-agent";
import type { Component, TUI } from "@bramburn/qi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Command-level coverage for the host-selector path. Only `src/config.ts` is mocked, so
 * persistence cannot touch a real agent dir; the host model selector is the real one.
 */
vi.mock("../src/config.ts", () => ({
	STATE_VERSION: 1,
	loadSelection: async () => ({ state: { version: 1, provider: null, modelId: null, selectedAt: null } }),
	saveSelection: vi.fn(async () => {}),
	clearSelection: vi.fn(async () => {}),
}));

const { handleCompactModelCommand } = await import("../src/command.ts");
const { collectCandidates } = await import("../src/candidates.ts");
const { createSummariserSession } = await import("../src/session.ts");
const { ModelPickerComponent } = await import("../src/picker.ts");
const { saveSelection } = await import("../src/config.ts");
const { fakeContext, fakeModel, fakeRegistry } = await import("./helpers.ts");

const summariser = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });
const sibling = fakeModel("cheap-provider", "big-context", { maxTokens: 8_000 });

function fakeRuntime(models: Model<Api>[]) {
	return {
		getAvailableSnapshot: () => models,
		getModel: (provider: string, id: string) =>
			models.find((model) => model.provider === provider && model.id === id),
		getError: () => undefined,
		refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
	};
}

/** `Component.handleInput` is optional; every picker we drive implements it. */
type DrivenComponent = Component & { handleInput(data: string): void };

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

function setup(models: Model<Api>[], options: { withRuntime?: boolean } = {}) {
	const fake = fakeRegistry({ models, unauthenticated: [] });
	const registry = {
		...fake,
		...(options.withRuntime === false ? {} : { runtime: fakeRuntime(models) }),
	} as unknown as ModelRegistry;
	const context = fakeContext({ modelRegistry: registry });
	const session = createSummariserSession();
	session.candidates = collectCandidates(registry);

	let component: DrivenComponent | undefined;
	(context.ctx.ui as unknown as { custom: unknown }).custom = (factory: unknown) =>
		new Promise((resolve) => {
			const create = factory as (
				tui: TUI,
				theme: unknown,
				keybindings: unknown,
				done: (result: unknown) => void,
			) => Component;
			component = create(fakeTui(), {}, {}, resolve) as DrivenComponent;
		});

	return { context, session, component: () => component };
}

beforeEach(() => {
	vi.clearAllMocks();
	initTheme("dark", false);
});

describe("/compact-model with a host model runtime", () => {
	it("opens qi's own model selector and stores the picked model", async () => {
		const { context, session, component } = setup([summariser]);

		const run = handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		const selector = component();
		expect(selector).toBeInstanceOf(ModelSelectorComponent);
		selector!.handleInput("\r");
		await run;

		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(saveSelection).toHaveBeenCalledWith("cheap-provider", "big-output");
		expect(context.notifications[0]?.message).toContain("cheap-provider/big-output");
	});

	it("pre-fills the host selector with the typed query", async () => {
		const { context, session, component } = setup([summariser, sibling]);

		const run = handleCompactModelCommand("big", context.ctx as ExtensionCommandContext, session);
		const selector = component() as ModelSelectorComponent;
		expect(selector).toBeInstanceOf(ModelSelectorComponent);
		expect(selector.getSearchInput().getValue()).toBe("big");
		selector.handleInput("\x1b");
		await run;

		expect(session.selection).toBeUndefined();
		expect(saveSelection).not.toHaveBeenCalled();
	});

	it("changes nothing when the host selector is cancelled", async () => {
		const { context, session, component } = setup([summariser]);

		const run = handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		component()!.handleInput("\x1b");
		await run;

		expect(session.selection).toBeUndefined();
		expect(saveSelection).not.toHaveBeenCalled();
		expect(context.notifications).toHaveLength(0);
	});
});

describe("/compact-model without a host model runtime", () => {
	it("falls back to the extension's own searchable picker", async () => {
		const { context, session, component } = setup([summariser], { withRuntime: false });

		const run = handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		const picker = component();
		expect(picker).toBeInstanceOf(ModelPickerComponent);
		picker!.handleInput("\r");
		await run;

		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});
});
