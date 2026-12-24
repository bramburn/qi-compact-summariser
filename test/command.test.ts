import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-cwd-"));
let hostCompactionModel: { provider: string; modelId: string } | undefined;
let failWrites = false;

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
	SettingsManager: {
		create: () => ({
			getCompactionModel: () => hostCompactionModel,
			setCompactionModel: (model: { provider: string; modelId: string } | undefined) => {
				if (failWrites) throw new Error("disk full");
				hostCompactionModel = model;
			},
			flush: async () => {},
			drainErrors: () => [],
		}),
	},
}));

const { clearSelection } = await import("../src/config.ts");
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
const scaledownGateway = fakeModel("openrouter", "scaledown/summarize", {
	baseUrl: "https://openrouter.ai/api/v1",
	maxTokens: 4_000,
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
	failWrites = false;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

/** Seed qi's persisted setting, the single source of truth (ADR-0010). */
function seedHost(provider: string, modelId: string): void {
	hostCompactionModel = { provider, modelId };
}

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
	it("reports no persisted setting", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("qi compaction model: none");
		expect(message).toContain("Effective: session model (qi built-in compaction)");
	});

	it("reports a qi setting as host-owned for a non-adapter model", async () => {
		seedHost("openai", "gpt-5");
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("qi compaction model: openai/gpt-5");
		expect(message).toContain("Effective: openai/gpt-5 (qi built-in compaction)");
	});

	it("reports the env source with auth", async () => {
		process.env.QI_COMPACT_MODEL = "cheap-provider/big-output";
		seedHost("openai", "gpt-5");
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("[QI_COMPACT_MODEL]");
		expect(message).toContain("auth ok");
	});

	it("reports a volatile fallback as session-only", async () => {
		seedHost("openai", "gpt-5");
		const { context, session } = setup();
		session.selection = { provider: "cheap-provider", modelId: "big-output" };
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("Session-only fallback: cheap-provider/big-output");
		expect(message).toContain("[session-only fallback (settings write failed)]");
	});

	it("reports the gateway chunk target for a ScaleDown gateway model", async () => {
		const bigGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const { context, session } = setupWithModels([sessionModel, bigGateway]);
		seedHost(bigGateway.provider, bigGateway.id);
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const message = context.notifications[0]?.message ?? "";
		expect(message).toContain("ScaleDown gateway chunk target: 48000 input tokens/chunk");
		expect(message).toContain("QI_SCALEDOWN_CHUNK_TOKENS");
	});

	it("omits the chunk window for a non-ScaleDown model", async () => {
		seedHost("openai", "gpt-5");
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message ?? "").not.toContain("chunk window");
	});

	it("warns when qi's setting holds the unsupported direct route", async () => {
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		seedHost(scaledownDirect.provider, scaledownDirect.id);
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const notification = context.notifications[0];
		expect(notification?.type).toBe("warning");
		expect(notification?.message ?? "").toContain("rejects streaming");
		expect(notification?.message ?? "").toContain("openrouter/scaledown/summarize");
	});

	it("reports the non-streaming transport and chunk target for an adapted direct ref", async () => {
		const bigDirect = fakeModel("scaledown", "summarize-1", {
			baseUrl: "https://api.scaledown.ai/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const { context, session } = setupWithModels([sessionModel, bigDirect]);
		session.scaledownTransportProviders.add("scaledown");
		seedHost(bigDirect.provider, bigDirect.id);
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const notification = context.notifications[0];
		expect(notification?.type).toBe("info");
		expect(notification?.message ?? "").toContain("non-streaming transport");
		expect(notification?.message ?? "").toContain("chunk target 48000 input tokens/chunk");
	});

	it("notes the per-session settings cache", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("after /reload or restart");
	});
});

describe("/compact-model clear and host", () => {
	it("clears the qi setting", async () => {
		seedHost("cheap-provider", "big-output");
		const { context, session } = setup();
		await handleCompactModelCommand("clear", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toBeUndefined();
		expect(context.notifications[0]?.message).toContain("cleared");
	});

	it("accepts reset as an alias", async () => {
		seedHost("cheap-provider", "big-output");
		const { context, session } = setup();
		await handleCompactModelCommand("reset", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toBeUndefined();
	});

	it("host is an alias and clears a volatile fallback too", async () => {
		seedHost("openai", "gpt-5");
		const { context, session } = setup();
		session.selection = { provider: "cheap-provider", modelId: "big-output" };
		await handleCompactModelCommand("host", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toBeUndefined();
		expect(hostCompactionModel).toBeUndefined();
		expect(context.notifications[0]?.message).toContain("each session's own model");
	});

	it("warns when the clear write fails", async () => {
		seedHost("cheap-provider", "big-output");
		failWrites = true;
		const { context, session } = setup();
		await handleCompactModelCommand("clear", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("disk full");
	});
});

describe("/compact-model <query>", () => {
	it("selects a unique match and writes qi settings", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("cheap-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(session.selection).toBeUndefined();
		expect(context.notifications[0]?.message).toContain("in qi settings (global)");
	});

	it("refuses to persist the ScaleDown direct route and names the gateway", async () => {
		const { context, session } = setupWithModels([sessionModel, scaledownDirect, scaledownGateway]);
		await handleCompactModelCommand("scaledown/summarize-1", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toBeUndefined();
		expect(session.selection).toBeUndefined();
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("rejects streaming");
		expect(context.notifications[0]?.message).toContain("openrouter/scaledown/summarize");
		expect(context.notifications[0]?.message).toContain("settings were not changed");
	});

	it("persists the ScaleDown direct route when its non-streaming transport is adapted", async () => {
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		session.scaledownTransportProviders.add("scaledown");
		await handleCompactModelCommand("scaledown/summarize-1", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toEqual({ provider: "scaledown", modelId: "summarize-1" });
		expect(context.notifications[0]?.type).toBe("info");
		expect(context.notifications[0]?.message).toContain("in qi settings (global)");
		expect(context.notifications[0]?.message).toContain("non-streaming transport");
	});

	it("falls back to a volatile selection when the write fails", async () => {
		failWrites = true;
		const { context, session } = setup();
		await handleCompactModelCommand("cheap-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(hostCompactionModel).toBeUndefined();
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("for this session only");
	});

	it("refuses to select a model without auth", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("noauth-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toBeUndefined();
		expect(hostCompactionModel).toBeUndefined();
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("No API key found");
	});

	it("clears instead of pinning when the session model is chosen", async () => {
		seedHost("cheap-provider", "big-output");
		const { context, session } = setup();
		await handleCompactModelCommand(
			"session-provider/session-model",
			context.ctx as ExtensionCommandContext,
			session,
		);
		expect(hostCompactionModel).toBeUndefined();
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
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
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

		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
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
		expect(hostCompactionModel).toEqual({ provider: "b", modelId: group[0]!.modelId });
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
		expect(hostCompactionModel).toEqual({ provider: "solo", modelId: slice[0]!.modelId });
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
		seedHost(summariserModel.provider, summariserModel.id);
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
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("reports a truncated probe as a warning", async () => {
		seedHost(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		const complete = vi.fn().mockResolvedValue({ stopReason: "length", content: [], usage: undefined });
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("hit the token cap");
	});
});

describe("/compact-model test on ScaleDown", () => {
	it("probes the gateway route with a plain user message and accepts plain text", async () => {
		seedHost(scaledownGateway.provider, scaledownGateway.id);
		const { context, session } = setupWithModels([sessionModel, scaledownGateway]);
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "## Goal\n\nFix the test." }],
			usage: { input: 10, output: 3 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);

		const [model, request, options] = complete.mock.calls[0]!;
		expect(model).toBe(scaledownGateway);
		expect(options.maxTokens).toBeLessThanOrEqual(4_000);
		const messages = (request as { messages: unknown[] }).messages;
		expect(messages).toHaveLength(1);
		expect(messages[0]).toMatchObject({ role: "user" });
		expect(JSON.stringify(messages)).not.toContain("toolResult");
		const notice = context.notifications[0]?.message ?? "";
		expect(notice).toContain("gateway route");
		expect(notice).toContain("budget 4000");
		expect(notice).toContain("summary 22 chars");
	});

	it("refuses to probe the direct route and names the OpenRouter remedy", async () => {
		seedHost(scaledownDirect.provider, scaledownDirect.id);
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		const complete = vi.fn();
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);
		expect(complete).not.toHaveBeenCalled();
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("rejects streaming");
		expect(context.notifications[0]?.message).toContain("openrouter/scaledown/summarize");
	});

	it("probes an adapted direct route through the non-streaming transport", async () => {
		seedHost(scaledownDirect.provider, scaledownDirect.id);
		const { context, session } = setupWithModels([sessionModel, scaledownDirect]);
		session.scaledownTransportProviders.add("scaledown");
		const complete = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [
				{
					type: "text",
					text: "A one-sentence probe summary.",
				},
			],
			usage: { input: 10, output: 3 },
		});
		(context.ctx.modelRegistry as unknown as { complete: typeof complete }).complete = complete;

		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);
		const [model, request, options] = complete.mock.calls[0]!;
		expect(model).toBe(scaledownDirect);
		expect(options.maxTokens).toBeLessThanOrEqual(4_000);
		expect((request as { messages: unknown[] }).messages).toHaveLength(1);
		const notice = context.notifications[0]?.message ?? "";
		expect(notice).toContain("direct route");
		expect(notice).toContain("budget 4000");
		expect(notice).toContain("summary 29 chars");
	});
});

describe("/compact-model help", () => {
	it("prints usage", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("help", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("/compact-model status");
	});
});
