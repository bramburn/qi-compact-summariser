import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-cwd-"));
let hostCompactionModel: { provider: string; modelId: string } | undefined;

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
	SettingsManager: {
		create: () => ({ getCompactionModel: () => hostCompactionModel }),
	},
}));

const { clearSelection, loadSelection, saveSelection } = await import("../src/config.ts");
const { getArgumentCompletions, handleCompactModelCommand, openDrillDownPicker } = await import("../src/command.ts");
const { buildSelectOptions, collectCandidates, filterCandidates, formatTokens, PICKER_VIEWPORT_ROWS } = await import(
	"../src/candidates.ts"
);
const { createSummariserSession } = await import("../src/session.ts");

import type { ExtensionCommandContext } from "@bramburn/qi-coding-agent";
import type { Candidate } from "../src/candidates.ts";
import type { ModelPickerComponent } from "../src/picker.ts";
import { fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });
const unauthenticatedModel = fakeModel("noauth-provider", "big-output", { maxTokens: 64_000 });
const scaledownDirect = fakeModel("scaledown", "summarize-1", {
	baseUrl: "https://api.scaledown.ai/v1",
	maxTokens: 8_192,
});

const allModels = [sessionModel, summariserModel, unauthenticatedModel];

function setup(options: { hasUI?: boolean; mode?: "tui" | "print" | "rpc"; unauthenticated?: string[] } = {}) {
	const fake = fakeRegistry({
		models: allModels,
		unauthenticated: options.unauthenticated ?? [unauthenticatedModel.provider],
	});
	const context = fakeContext({
		modelRegistry: fake.registry,
		model: sessionModel,
		cwd,
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
	});
	const session = createSummariserSession();
	session.candidates = collectCandidates(fake.registry);
	return { fake, context, session };
}

function setupWithModels(
	models: ReturnType<typeof fakeModel>[],
	options: { hasUI?: boolean; mode?: "tui" | "print" | "rpc"; unauthenticated?: string[] } = {},
) {
	const fake = fakeRegistry({ models, unauthenticated: options.unauthenticated ?? [] });
	const context = fakeContext({
		modelRegistry: fake.registry,
		model: models[0],
		cwd,
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
	});
	const session = createSummariserSession();
	session.candidates = collectCandidates(fake.registry);
	return { fake, context, session };
}

/** Replace `ctx.ui.custom` with a driver that captures the rendered picker. */
function installPickerDriver(context: ReturnType<typeof fakeContext>): () => ModelPickerComponent | undefined {
	let component: ModelPickerComponent | undefined;
	(context.ctx.ui as unknown as { custom: unknown }).custom = (factory: unknown) =>
		new Promise((resolve) => {
			const create = factory as (
				tui: unknown,
				theme: unknown,
				keybindings: unknown,
				done: (result: Candidate | undefined) => void,
			) => ModelPickerComponent;
			component = create({}, {}, {}, (result) => resolve(result));
		});
	return () => component;
}

function providerLabelFor(candidates: Candidate[], provider: string): string {
	const group = candidates.filter((candidate) => candidate.provider === provider);
	const largest = group.reduce((max, candidate) => Math.max(max, candidate.maxTokens), 0);
	return `${provider} — ${group.length} model(s), up to out ${formatTokens(largest)}`;
}

beforeEach(async () => {
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

describe("/compact-model argument completions", () => {
	it("offers subcommands for a bare prefix", () => {
		const { session } = setup();
		const items = getArgumentCompletions("st", session);
		expect(items?.map((item) => item.value)).toEqual(["status"]);
	});

	it("offers matching models for a query", () => {
		const { session } = setup();
		const items = getArgumentCompletions("big-out", session);
		expect(items?.map((item) => item.value)).toEqual(
			expect.arrayContaining(["cheap-provider/big-output", "noauth-provider/big-output"]),
		);
	});

	it("returns null when nothing matches", () => {
		const { session } = setup();
		expect(getArgumentCompletions("zzzzz", session)).toBeNull();
	});

	it("includes context and output budget in the description", () => {
		const { session } = setup();
		const items = getArgumentCompletions("cheap-provider", session);
		expect(items?.[0]?.description).toContain("out");
	});

	it("offers the host subcommand", () => {
		const { session } = setup();
		expect(getArgumentCompletions("ho", session)?.map((item) => item.value)).toEqual(["host"]);
	});
});

describe("/compact-model status", () => {
	it("reports no selection", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("none configured");
	});

	it("reports the persisted selection and its source", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("cheap-provider/big-output");
		expect(message).toContain("[state]");
		expect(message).toContain("auth ok");
	});

	it("reports the env source", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		process.env.QI_COMPACT_MODEL = "cheap-provider/big-output";
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("[env]");
	});

	it("reports both arguments and names the winner", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("cheap-provider/big-output");
		expect(message).toContain("qi compaction model: openai/gpt-5");
		expect(message).toContain("extension overrides qi");
	});

	it("reports agreement instead of an override", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("same as qi; extension defers");
	});

	it("reports qi's model when the extension has no selection", async () => {
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("none configured");
		expect(message).toContain("Effective: openai/gpt-5 (qi built-in)");
	});
});

describe("/compact-model clear", () => {
	it("drops the persisted selection", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand("clear", context.ctx as ExtensionCommandContext, session);
		expect((await loadSelection()).state.selection?.provider ?? null).toBeNull();
		expect(context.notifications[0]?.message).toContain("session model");
	});

	it("accepts reset as an alias", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand("reset", context.ctx as ExtensionCommandContext, session);
		expect((await loadSelection()).state.selection?.provider ?? null).toBeNull();
	});
});

describe("/compact-model host", () => {
	it("clears both selections and defers to qi's compaction model", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		await handleCompactModelCommand("host", context.ctx as ExtensionCommandContext, session);

		expect(session.selection).toBeUndefined();
		expect((await loadSelection()).state.selection?.provider ?? null).toBeNull();
		expect(context.notifications[0]?.message).toContain("Deferring to qi's compaction model: openai/gpt-5");
	});

	it("says the session model is used when qi has no setting", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		await handleCompactModelCommand("host", context.ctx as ExtensionCommandContext, session);

		expect(context.notifications[0]?.message).toContain("No qi compaction model is set");
	});
});

describe("/compact-model <query>", () => {
	it("selects a unique match and persists it", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("cheap-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect((await loadSelection()).state.selection?.provider ?? null).toBe("cheap-provider");
	});

	it("refuses to select a model without auth", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("noauth-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toBeUndefined();
		expect((await loadSelection()).state.selection?.provider ?? null).toBeNull();
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("No API key found");
	});

	it("clears instead of pinning when the session model is chosen", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand(
			"session-provider/session-model",
			context.ctx as ExtensionCommandContext,
			session,
		);
		expect((await loadSelection()).state.selection?.provider ?? null).toBeNull();
		expect(context.notifications[0]?.message).toContain("is the session model");
	});

	it("warns when nothing matches", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("zzzzz", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("No model matches");
	});

	it("opens the picker when several models match", async () => {
		const { context, session } = setup();
		const driver = installPickerDriver(context);
		const run = handleCompactModelCommand("big-output", context.ctx as ExtensionCommandContext, session);
		expect(driver()).toBeDefined();
		driver()!.handleInput("\x1b");
		await run;
	});
});

describe("/compact-model picker", () => {
	it("opens the searchable picker and stores the chosen model", async () => {
		const { context, session } = setup();
		const driver = installPickerDriver(context);
		const run = handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		const component = driver();
		expect(component).toBeDefined();
		component!.handleInput("\r");
		await run;
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("lists candidates largest output budget first", async () => {
		const { context, session } = setup();
		const driver = installPickerDriver(context);
		const run = handleCompactModelCommand("list", context.ctx as ExtensionCommandContext, session);
		const component = driver();
		expect(component).toBeDefined();
		const rows = component!.render(200);
		expect(rows[1]).toContain("out 64k");
		component!.handleInput("\x1b");
		await run;
	});

	it("does not open a picker without a UI", async () => {
		const { context, session } = setup({ hasUI: false, mode: "print" });
		const driver = installPickerDriver(context);
		await handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		expect(driver()).toBeUndefined();
		expect(context.selections).toHaveLength(0);
		expect(context.notifications[0]?.message).toContain("QI_COMPACT_MODEL");
	});

	it("degrades to the drill-down in non-TUI modes", async () => {
		const { context, session } = setup({ hasUI: true, mode: "rpc" });
		const driver = installPickerDriver(context);
		await handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		expect(driver()).toBeUndefined();
		expect(context.selections).toHaveLength(0);
		expect(context.notifications[0]?.message).toContain("model(s) available");
	});

	it("falls back to the drill-down when the custom component fails", async () => {
		const { context, session } = setup();
		(context.ctx.ui as unknown as { custom: unknown }).custom = async () => {
			throw new Error("custom unavailable");
		};
		const group = session.candidates.filter((candidate) => candidate.provider === "cheap-provider");
		context.select([providerLabelFor(session.candidates, "cheap-provider"), buildSelectOptions(group)[0]!.label]);

		await handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);

		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("passes a typed query's ranked matches to the picker", async () => {
		const { context, session } = setup();
		const driver = installPickerDriver(context);
		const run = handleCompactModelCommand("big-out", context.ctx as ExtensionCommandContext, session);
		const component = driver();
		expect(component).toBeDefined();
		expect(component!.render(200)[0]).toContain("2 of 2");
		component!.handleInput("\x1b");
		await run;
		expect(session.selection).toBeUndefined();
	});
});

describe("/compact-model too many matches", () => {
	it("previews at most MAX_PREVIEW_LINES and points at picker search", async () => {
		const models = Array.from({ length: 15 }, (_, index) =>
			fakeModel(`provider-${index}`, "big-output", { maxTokens: 32_000 + index }),
		);
		const { context, session } = setupWithModels(models);
		await handleCompactModelCommand("big", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("15 models match");
		expect(message).toContain("with search");
		// Header + 5 preview lines + footer.
		expect(message.split("\n")).toHaveLength(7);
	});
});

describe("/compact-model drill-down fallback", () => {
	it("reaches every candidate in at most two selections", async () => {
		const models = ["a", "b", "c"].flatMap((provider) =>
			Array.from({ length: 8 }, (_, index) => fakeModel(provider, `m-${index}`, { maxTokens: 1_000 + index * 100 })),
		);
		const { context, session } = setupWithModels(models);
		const candidates = session.candidates;
		const group = candidates.filter((candidate) => candidate.provider === "b");
		const modelLabel = buildSelectOptions(group)[0]!.label;
		context.select([providerLabelFor(candidates, "b"), modelLabel]);

		await openDrillDownPicker(context.ctx as ExtensionCommandContext, session, candidates);

		const providerOptions = context.selections[0] ?? [];
		expect(providerOptions).toContain(providerLabelFor(candidates, "b"));
		expect(providerOptions[0]).toContain("model(s), up to out");
		expect(session.selection).toEqual({ provider: "b", modelId: group[0]!.modelId });
	});

	it("pages a provider group larger than one viewport", async () => {
		const models = Array.from({ length: 15 }, (_, index) =>
			fakeModel("solo", `m-${String(index).padStart(2, "0")}`, { maxTokens: 15_000 - index * 100 }),
		);
		const { context, session } = setupWithModels(models);
		const candidates = session.candidates;
		const group = candidates.filter((candidate) => candidate.provider === "solo");
		const pageCount = Math.ceil(group.length / PICKER_VIEWPORT_ROWS);
		const pageIndex = pageCount - 1;
		const slice = group.slice(pageIndex * PICKER_VIEWPORT_ROWS, (pageIndex + 1) * PICKER_VIEWPORT_ROWS);
		const pageLabel = `Page ${pageIndex + 1}/${pageCount} — out ${formatTokens(slice[slice.length - 1]!.maxTokens)}–${formatTokens(slice[0]!.maxTokens)}`;
		const modelLabel = buildSelectOptions(slice)[0]!.label;
		context.select([providerLabelFor(candidates, "solo"), pageLabel, modelLabel]);

		await openDrillDownPicker(context.ctx as ExtensionCommandContext, session, candidates);

		expect(context.selections[1]?.length).toBe(pageCount);
		expect(session.selection).toEqual({ provider: "solo", modelId: slice[0]!.modelId });
	});

	it("cancel at either step leaves the persisted selection untouched", async () => {
		const models = [fakeModel("p", "one"), fakeModel("p", "two")];
		const { context, session } = setupWithModels(models);
		const candidates = session.candidates;

		context.select([]);
		await openDrillDownPicker(context.ctx as ExtensionCommandContext, session, candidates);
		expect(session.selection).toBeUndefined();

		context.select([providerLabelFor(candidates, "p")]);
		await openDrillDownPicker(context.ctx as ExtensionCommandContext, session, candidates);
		expect(session.selection).toBeUndefined();
		expect(context.notifications).toHaveLength(0);
	});

	it("offers duplicate-looking candidates as distinct, selectable options", async () => {
		const first = fakeModel("p", "same", { api: "api-one" });
		const second = fakeModel("p", "same", { api: "api-two" });
		const { context, session } = setupWithModels([first, second]);
		const candidates = session.candidates;
		const group = candidates.filter((candidate) => candidate.provider === "p");
		const options = buildSelectOptions(group);
		expect(options).toHaveLength(2);
		expect(options[0]!.label).not.toBe(options[1]!.label);

		context.select([providerLabelFor(candidates, "p"), options[1]!.label]);
		await openDrillDownPicker(context.ctx as ExtensionCommandContext, session, candidates);
		expect(context.selections[1]).toEqual(options.map((option) => option.label));
	});
});

describe("/compact-model completions agree with the picker", () => {
	it("returns the same refs in the same order as filterCandidates", () => {
		const { session } = setup();
		const query = "big-out";
		const expected = filterCandidates(session.candidates, query).map((candidate) => candidate.ref);
		const items = getArgumentCompletions(query, session) ?? [];
		expect(items.map((item) => item.value)).toEqual(expected);
	});
});

describe("/compact-model test", () => {
	it("warns when nothing is selected", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("No summariser model selected");
	});

	it("probes qi's compaction model when only that argument is set", async () => {
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context, session } = setup();
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 1, output: 1 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		expect(complete).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls[0]![0]).toBe(summariserModel);
		expect(context.notifications[0]?.message).toContain("qi compaction model");
	});

	it("reports a successful probe and does not persist anything", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 12, output: 3 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		expect(complete).toHaveBeenCalledTimes(1);
		expect(context.notifications[0]?.message).toContain("responded in");
		expect((await loadSelection()).state.selection?.provider ?? null).toBe("cheap-provider");
	});

	it("reports a truncated probe as a warning", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		const complete = vi.fn().mockResolvedValue({ stopReason: "length", content: [], usage: undefined });
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("hit the token cap");
	});
});

describe("/compact-model test on ScaleDown", () => {
	it("probes with a plain user message, unwraps the envelope, and reports the route budget", async () => {
		await saveSelection(scaledownDirect.provider, scaledownDirect.id);
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		const envelope = JSON.stringify({ summary: "one sentence summary", finish_reason: "stop" });
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: envelope }],
			usage: { input: 10, output: 3 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		const [model, request, options] = complete.mock.calls[0]!;
		expect(model).toBe(scaledownDirect);
		expect(options.maxTokens).toBeLessThanOrEqual(1000);
		const messages = (request as { messages: unknown[] }).messages;
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({ role: "user" });
		expect(JSON.stringify(messages)).not.toContain("toolResult");
		const notice = context.notifications[0]?.message ?? "";
		expect(notice).toContain("direct route");
		expect(notice).toContain("budget 1000");
		expect(notice).toContain("summary 20 chars");
	});

	it("warns when the ScaleDown envelope is malformed", async () => {
		await saveSelection(scaledownDirect.provider, scaledownDirect.id);
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "not json" }],
			usage: { input: 1, output: 1 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("envelope was malformed");
	});
});

describe("/compact-model help", () => {
	it("prints usage", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("help", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("/compact-model status");
	});
});
