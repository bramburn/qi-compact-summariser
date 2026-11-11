import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cmd-cwd-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { clearSelection, loadSelection, saveSelection } = await import("../src/config.ts");
const { getArgumentCompletions, handleCompactModelCommand } = await import("../src/command.ts");
const { collectCandidates } = await import("../src/candidates.ts");
const { createSummariserSession } = await import("../src/session.ts");

import type { ExtensionCommandContext } from "@bramburn/qi-coding-agent";
import { fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });
const unauthenticatedModel = fakeModel("noauth-provider", "big-output", { maxTokens: 64_000 });

const allModels = [sessionModel, summariserModel, unauthenticatedModel];

function setup(options: { hasUI?: boolean; mode?: "tui" | "print"; unauthenticated?: string[] } = {}) {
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

beforeEach(async () => {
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
});

describe("/compact-model clear", () => {
	it("drops the persisted selection", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand("clear", context.ctx as ExtensionCommandContext, session);
		expect((await loadSelection()).state.provider).toBeNull();
		expect(context.notifications[0]?.message).toContain("session model");
	});

	it("accepts reset as an alias", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context, session } = setup();
		await handleCompactModelCommand("reset", context.ctx as ExtensionCommandContext, session);
		expect((await loadSelection()).state.provider).toBeNull();
	});
});

describe("/compact-model <query>", () => {
	it("selects a unique match and persists it", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("cheap-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect((await loadSelection()).state.provider).toBe("cheap-provider");
	});

	it("refuses to select a model without auth", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("noauth-provider/big-output", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toBeUndefined();
		expect((await loadSelection()).state.provider).toBeNull();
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
		expect((await loadSelection()).state.provider).toBeNull();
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
		await handleCompactModelCommand("big-output", context.ctx as ExtensionCommandContext, session);
		expect(context.selections).toHaveLength(1);
	});
});

describe("/compact-model picker", () => {
	it("opens the picker with no arguments and stores the chosen model", async () => {
		const { context, session } = setup();
		context.ctx.ui.select = async (_title: string, values: string[]) => {
			context.selections.push(values);
			return values.find((value) => value.startsWith("cheap-provider/big-output"));
		};
		await handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("lists candidates largest output budget first", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("list", context.ctx as ExtensionCommandContext, session);
		const options = context.selections[0] ?? [];
		expect(options[0]).toContain("out 64k");
	});

	it("does not open a picker without a UI", async () => {
		const { context, session } = setup({ hasUI: false, mode: "print" });
		await handleCompactModelCommand("", context.ctx as ExtensionCommandContext, session);
		expect(context.selections).toHaveLength(0);
		expect(context.notifications[0]?.message).toContain("QI_COMPACT_MODEL");
	});
});

describe("/compact-model test", () => {
	it("warns when nothing is selected", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("No summariser model selected");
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
		expect((await loadSelection()).state.provider).toBe("cheap-provider");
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

describe("/compact-model help", () => {
	it("prints usage", async () => {
		const { context, session } = setup();
		await handleCompactModelCommand("help", context.ctx as ExtensionCommandContext, session);
		expect(context.notifications[0]?.message).toContain("/compact-model status");
	});
});
