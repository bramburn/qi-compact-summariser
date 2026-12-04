import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-hook-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-cwd-"));
let hostCompactionModel: { provider: string; modelId: string } | undefined;

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
	SettingsManager: {
		create: () => ({
			getCompactionModel: () => hostCompactionModel,
			setCompactionModel: (model: { provider: string; modelId: string } | undefined) => {
				hostCompactionModel = model;
			},
			flush: async () => {},
			drainErrors: () => [],
		}),
	},
}));

const { compact } = await import("@bramburn/qi-coding-agent");
const { clearSelection } = await import("../src/config.ts");
const { handleSessionBeforeCompact } = await import("../src/summarise.ts");
const { createSummariserSession: createBaseSession } = await import("../src/session.ts");

/**
 * Seed a volatile fallback (ADR-0010): the state a session is in when a qi
 * settings write failed. These suites exercise the interception path, so a
 * non-adapter model must arrive as a fallback rather than as a qi setting
 * (a non-adapter qi setting is deliberately host-owned).
 */
let testFallback: { provider: string; modelId: string } | undefined;
async function saveSelection(provider: string, modelId: string): Promise<void> {
	testFallback = { provider, modelId };
}
function createSummariserSession() {
	const session = createBaseSession();
	if (testFallback) session.selection = { ...testFallback };
	return session;
}

import type { Api, Model } from "@bramburn/qi-ai";
import type { CompactionResult } from "@bramburn/qi-coding-agent";
import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

function setup(options: { models?: Model<Api>[]; unauthenticated?: string[] } = {}) {
	const fake = fakeRegistry({
		models: options.models ?? [sessionModel, summariserModel],
		unauthenticated: options.unauthenticated,
	});
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	return { fake, context };
}

function writeProjectSettings(compaction: Record<string, unknown>): void {
	mkdirSync(join(cwd, ".qi"), { recursive: true });
	writeFileSync(join(cwd, ".qi", "settings.json"), JSON.stringify({ compaction }), "utf8");
}

beforeEach(async () => {
	compactMock.mockReset();
	testFallback = undefined;
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
	writeProjectSettings({});
});

describe("handleSessionBeforeCompact", () => {
	it("does nothing when no summariser is selected", async () => {
		const { context } = setup();
		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());
		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
	});

	it("does nothing when the selected model is the session model", async () => {
		await saveSelection(sessionModel.provider, sessionModel.id);
		const { context } = setup();
		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());
		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
	});

	it("delegates to the host compact() with the selected model and its own auth", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockResolvedValue(fakeCompactionResult("from cheap model"));

		const event = fakeCompactEvent();
		const result = await handleSessionBeforeCompact(event, context.ctx, createSummariserSession());

		expect(result).toEqual({ compaction: fakeCompactionResult("from cheap model") });
		expect(compactMock).toHaveBeenCalledTimes(1);

		const [preparation, model, apiKey, headers, customInstructions, signal, thinking, streamFn, env] =
			compactMock.mock.calls[0]!;
		expect(preparation).toBe(event.preparation);
		expect(model).toBe(summariserModel);
		expect(apiKey).toBe(`${summariserModel.provider}-key`);
		expect(headers).toEqual({ "x-provider": summariserModel.provider });
		expect(customInstructions).toBeUndefined();
		expect(signal).toBe(event.signal);
		expect(thinking).toBe("off");
		expect(streamFn).toBeUndefined();
		expect(env).toEqual({ PROVIDER: summariserModel.provider });
	});

	it("forwards the configured summary budget and thinking level", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		writeProjectSettings({ summaryMaxTokens: 4096, summaryThinking: "low" });
		const { context } = setup();
		compactMock.mockResolvedValue(fakeCompactionResult());

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		const call = compactMock.mock.calls[0]!;
		expect(call[6]).toBe("low");
		expect(call[12]).toBe(4096);
	});

	it("prefers a session override over persisted state", async () => {
		await saveSelection("cheap-provider", "big-output");
		const other = fakeModel("other-provider", "other-model", { maxTokens: 40_000 });
		const { context } = setup({ models: [sessionModel, summariserModel, other] });

		const session = createSummariserSession();
		session.selection = { provider: other.provider, modelId: other.id };
		compactMock.mockResolvedValue(fakeCompactionResult());

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(compactMock.mock.calls[0]![1]).toBe(other);
	});

	it("prefers QI_COMPACT_MODEL over qi's setting", async () => {
		hostCompactionModel = { provider: "cheap-provider", modelId: "big-output" };
		process.env.QI_COMPACT_MODEL = "other-provider/other-model";
		const other = fakeModel("other-provider", "other-model", { maxTokens: 40_000 });
		const { context } = setup({ models: [sessionModel, summariserModel, other] });
		compactMock.mockResolvedValue(fakeCompactionResult());

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(compactMock.mock.calls[0]![1]).toBe(other);
	});

	it("warns and falls through when auth cannot be resolved", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup({ unauthenticated: [summariserModel.provider] });

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toHaveLength(1);
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("No API key found");
	});

	it("stays silent when an unresolvable qi setting leaves compaction host-owned", async () => {
		hostCompactionModel = { provider: "gone-provider", modelId: "gone-model" };
		const { context } = setup();
		const session = createSummariserSession();

		expect(await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session)).toBeUndefined();
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session)).toBeUndefined();

		expect(context.notifications).toEqual([]);
		expect(compactMock).not.toHaveBeenCalled();
	});

	it("never throws when compact() rejects, and warns instead", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValue(
			new Error("Summarization failed: generation hit the token cap and the summary is incomplete"),
		);

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		expect(context.notifications).toHaveLength(1);
		expect(context.notifications[0]?.type).toBe("warning");
		expect(context.notifications[0]?.message).toContain("generation hit the token cap");
		expect(context.notifications[0]?.message).toContain("Falling back to qi's built-in compaction");
	});

	it("never throws when compact() rejects with a non-Error value", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValue("socket closed");

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		expect(context.notifications[0]?.message).toContain("socket closed");
	});

	it("skips silently when the signal is already aborted", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const controller = new AbortController();
		controller.abort();

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result).toEqual({ cancel: true });
		expect(context.notifications).toEqual([]);
		expect(compactMock).not.toHaveBeenCalled();
	});

	it("skips silently when the signal aborts during compaction", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const controller = new AbortController();
		compactMock.mockImplementation(async () => {
			controller.abort();
			throw new Error("aborted");
		});

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result).toEqual({ cancel: true });
		expect(context.notifications).toEqual([]);
	});

	it("abstains for a non-adapter qi setting (host owns compaction)", async () => {
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context } = setup();

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
	});

	it("overrides qi's compaction model with one advisory per session", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context } = setup();
		compactMock.mockResolvedValue(fakeCompactionResult());
		const session = createSummariserSession();

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(compactMock).toHaveBeenCalledTimes(2);
		expect(compactMock.mock.calls[0]![1]).toBe(summariserModel);
		expect(context.notifications).toHaveLength(1);
		expect(context.notifications[0]?.message).toContain("openai/gpt-5");
		expect(context.notifications[0]?.message).toContain("/compact-model host");
	});

	it("leaves compaction to qi when only qi's compaction model is set", async () => {
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context } = setup();

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
	});

	it("still overrides qi when the selected model is the session model", async () => {
		await saveSelection(sessionModel.provider, sessionModel.id);
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		const { context } = setup();
		compactMock.mockResolvedValue(fakeCompactionResult());

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(compactMock.mock.calls[0]![1]).toBe(sessionModel);
	});

	it("forwards the host CompactionResult unchanged", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const hostResult: CompactionResult<{ readFiles: string[] }> = {
			summary: "kept",
			firstKeptEntryId: "entry-7",
			tokensBefore: 12_345,
			estimatedTokensAfter: 900,
			details: { readFiles: ["a.ts"] },
		};
		compactMock.mockResolvedValue(hostResult);

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result?.compaction).toBe(hostResult);
		expect(result?.compaction).not.toHaveProperty("id");
	});
});
