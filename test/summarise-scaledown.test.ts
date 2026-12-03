import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-scaledown-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-scaledown-cwd-"));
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
const { createSummariserSession } = await import("../src/session.ts");

import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const directScaleDown = fakeModel("scaledown", "summarize-1", {
	baseUrl: "https://api.scaledown.ai/v1",
	maxTokens: 8_192,
});
const gatewayScaleDown = fakeModel("openrouter", "scaledown/summarize", {
	baseUrl: "https://openrouter.ai/api/v1",
	maxTokens: 4_000,
});
const ordinaryModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

const ENVELOPE = JSON.stringify({
	summary: "The user asked to fix a failing test; the assistant found an off-by-one error.",
	input_chars: 120,
	output_chars: 90,
	latency_ms: 200,
	input_tokens: 30,
	finish_reason: "stop",
	notice: null,
	ocr_text: null,
});

function preparation() {
	return {
		messagesToSummarize: [
			{ role: "user", content: [{ type: "text", text: "Fix the failing test." }], timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } }],
				api: "openai-completions",
				provider: "test",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "export const a = 1;" }],
				isError: false,
				timestamp: 3,
			},
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
	};
}

function setup() {
	const fake = fakeRegistry({ models: [sessionModel, directScaleDown, gatewayScaleDown, ordinaryModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	return { context };
}

function lastCall() {
	const call = compactMock.mock.calls.at(-1);
	if (!call) throw new Error("compact() was not called");
	return call;
}

beforeEach(async () => {
	compactMock.mockReset();
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

describe("ScaleDown request shaping", () => {
	it("sends one plain user message and clamps the direct route to 1000 tokens", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult(ENVELOPE));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toBe(
			"The user asked to fix a failing test; the assistant found an off-by-one error.",
		);
		const [prep, model, , , , , thinking, , , , , , summaryMaxTokens] = lastCall();
		const shaped = prep as unknown as { messagesToSummarize: { role: string; content: unknown }[] };
		expect(shaped.messagesToSummarize).toHaveLength(1);
		expect(shaped.messagesToSummarize[0]?.role).toBe("user");
		expect(JSON.stringify(shaped.messagesToSummarize)).not.toContain('"type":"toolCall"');
		expect(JSON.stringify(shaped.messagesToSummarize)).not.toContain('"role":"tool');
		expect(JSON.stringify(shaped.messagesToSummarize)).toContain("assistant called read");
		expect((model as { maxTokens: number }).maxTokens).toBe(1000);
		expect((model as { samplingParams?: unknown }).samplingParams).toBeUndefined();
		expect(thinking).toBe("off");
		expect(summaryMaxTokens).toBe(1000);
	});

	it("keeps the registry-advertised gateway budget instead of clamping to 1000", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult(ENVELOPE));
		await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		const [, model, , , , , , , , , , , summaryMaxTokens] = lastCall();
		expect((model as { maxTokens: number }).maxTokens).toBe(4_000);
		expect(summaryMaxTokens).toBe(4_000);
	});

	it("passes a larger gateway budget through unchanged", async () => {
		const largeGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 16_384,
		});
		const fake = fakeRegistry({ models: [sessionModel, largeGateway] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: largeGateway.provider, modelId: largeGateway.id };
		compactMock.mockResolvedValueOnce(fakeCompactionResult(ENVELOPE));
		await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		const [, model, , , , , , , , , , , summaryMaxTokens] = lastCall();
		expect((model as { maxTokens: number }).maxTokens).toBe(16_384);
		expect(summaryMaxTokens).toBe(16_384);
	});

	it("preserves message boundaries and shapes the chunk window to 48k on the gateway route", async () => {
		const bigGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigGateway] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigGateway.provider, modelId: bigGateway.id };
		compactMock.mockResolvedValueOnce(fakeCompactionResult("## Goal\n\nFix the test."));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toContain("Fix the test.");
		expect(compactMock).toHaveBeenCalledTimes(1);
		const [prep, model] = lastCall();
		const shaped = prep as unknown as { messagesToSummarize: { role: string }[]; isSplitTurn: boolean };
		expect(shaped.messagesToSummarize.map((m) => m.role)).toEqual(["user", "user", "user"]);
		expect(JSON.stringify(shaped.messagesToSummarize)).not.toContain('"role":"tool');
		expect((model as { contextWindow: number }).contextWindow).toBe(120_003);
		expect((model as { maxTokens: number }).maxTokens).toBe(4_000);
	});

	it("honours QI_SCALEDOWN_CHUNK_TOKENS and derives the window from the host formula", async () => {
		const bigGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigGateway] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigGateway.provider, modelId: bigGateway.id };
		process.env.QI_SCALEDOWN_CHUNK_TOKENS = "80000";
		try {
			compactMock.mockResolvedValueOnce(fakeCompactionResult("ok"));
			await handleSessionBeforeCompact(
				fakeCompactEvent({ preparation: { ...preparation() } as never }),
				context.ctx,
				createSummariserSession(),
			);
		} finally {
			delete process.env.QI_SCALEDOWN_CHUNK_TOKENS;
		}
		const [, model] = lastCall();
		expect((model as { contextWindow: number }).contextWindow).toBe(200_003);
	});

	it("keeps the split-turn prefix on the gateway route so the host can chunk both", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("ok"));
		await handleSessionBeforeCompact(
			fakeCompactEvent({
				preparation: {
					...preparation(),
					isSplitTurn: true,
					turnPrefixMessages: [
						{ role: "user", content: [{ type: "text", text: "start of the turn" }], timestamp: 9 },
					],
				} as never,
			}),
			context.ctx,
			createSummariserSession(),
		);
		const [prep] = lastCall();
		const shaped = prep as unknown as { isSplitTurn: boolean; turnPrefixMessages: { role: string }[] };
		expect(shaped.isSplitTurn).toBe(true);
		expect(shaped.turnPrefixMessages).toHaveLength(1);
		expect(JSON.stringify(shaped.turnPrefixMessages)).toContain("start of the turn");
	});

	it("abstains before any call when flattening produces no text", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation(), messagesToSummarize: [] } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toHaveLength(0);
	});
});

describe("ScaleDown response validation", () => {
	it("returns the parsed summary plus the host file-operation suffix", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		const suffix = "\n\n<read-files>\nsrc/a.ts\n</read-files>";
		compactMock.mockResolvedValueOnce(fakeCompactionResult(`${ENVELOPE}${suffix}`));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result?.compaction?.summary).toBe(
			`The user asked to fix a failing test; the assistant found an off-by-one error.${suffix}`,
		);
	});

	it("rejects inner finish_reason length with one warning, even when the outer reason is stop", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(
			fakeCompactionResult(JSON.stringify({ summary: "partial", finish_reason: "length" })),
		);
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("1000");
		expect(warnings[0]?.message).toContain("NOT persisted");
	});

	it("rejects inner length on the gateway route and names the advertised cap", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(
			fakeCompactionResult(JSON.stringify({ summary: "partial", finish_reason: "length" })),
		);
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("advertised 4000");
	});

	it("stays silent for an aborted compaction even when the envelope would be rejected", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		const controller = new AbortController();
		controller.abort();
		compactMock.mockResolvedValueOnce(
			fakeCompactionResult(JSON.stringify({ summary: "partial", finish_reason: "length" })),
		);
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never, signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		expect(context.notifications).toHaveLength(0);
	});

	it("accepts the gateway's plain-text summary (OpenRouter strips the envelope)", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("## Goal\n\nFix the test.\n\n## Progress\n\n- done"));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result?.compaction?.summary).toContain("Fix the test.");
		expect(context.notifications).toHaveLength(0);
	});

	it("fails closed on malformed content from the direct API", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("not the documented envelope"));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});
});

describe("ScaleDown error mapping", () => {
	it("maps 402 to one credits warning", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error('402: {"message":"Insufficient credits"}'));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("insufficient credits");
	});

	it("explains the direct-API streaming rejection once and blocks the ref", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 400 status code (no body)"));
		const session = createSummariserSession();
		expect(
			await handleSessionBeforeCompact(
				fakeCompactEvent({ preparation: { ...preparation() } as never }),
				context.ctx,
				session,
			),
		).toBeUndefined();
		expect(session.capabilityBlockedRefs.has(`${directScaleDown.provider}/${directScaleDown.id}`)).toBe(true);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("streaming");
		expect(warnings[0]?.message).toContain("openrouter/scaledown/summarize");

		// Blocked ref abstains silently from then on.
		expect(
			await handleSessionBeforeCompact(
				fakeCompactEvent({ preparation: { ...preparation() } as never }),
				context.ctx,
				session,
			),
		).toBeUndefined();
		expect(compactMock).toHaveBeenCalledTimes(1);
	});

	it("includes span size, chunk window, and recovery guidance on a gateway timeout", async () => {
		const bigGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigGateway] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigGateway.provider, modelId: bigGateway.id };
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 504"));
		await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation(), tokensBefore: 900_000 } as never }),
			context.ctx,
			createSummariserSession(),
		);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		const message = warnings[0]?.message ?? "";
		expect(message).toContain("3 messages / 900000 tokens");
		expect(message).toContain("gateway chunks at 48000 tokens");
		expect(message).toContain("no persisted summary yet");
	});

	it("omits the recovery sentence once a summary is already persisted", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 504"));
		await handleSessionBeforeCompact(
			fakeCompactEvent({
				preparation: { ...preparation(), previousSummary: "earlier summary", tokensBefore: 5_000 } as never,
			}),
			context.ctx,
			createSummariserSession(),
		);
		const message = context.notifications.find((n) => n.type === "warning")?.message ?? "";
		expect(message).toContain("3 messages / 5000 tokens");
		expect(message).not.toContain("no persisted summary yet");
	});

	it("maps 422 to one malformed-request warning", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("422: malformed request body"));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("malformed");
	});
});

describe("non-adapter path", () => {
	it("passes the original preparation, model, thinking, and budget through unchanged", async () => {
		const { context } = setup();
		const session = createSummariserSession();
		// A non-adapter qi setting is host-owned (ADR-0010); the volatile fallback
		// path still passes ordinary models through unchanged.
		session.selection = { provider: ordinaryModel.provider, modelId: ordinaryModel.id };
		const event = fakeCompactEvent({ preparation: { ...preparation() } as never });
		compactMock.mockResolvedValueOnce(fakeCompactionResult("plain summary"));
		const result = await handleSessionBeforeCompact(event, context.ctx, session);

		expect(result?.compaction?.summary).toBe("plain summary");
		const [prep, model, apiKey, headers, custom, signal, thinking, streamFn, , , , replayPrefix, summaryMax] =
			lastCall();
		expect(prep).toBe(event.preparation);
		expect(model).toBe(ordinaryModel);
		expect(apiKey).toBe("cheap-provider-key");
		expect(headers).toEqual({ "x-provider": "cheap-provider" });
		expect(custom).toBeUndefined();
		expect(signal).toBe(event.signal);
		expect(thinking).toBe("off");
		expect(streamFn).toBeUndefined();
		expect(replayPrefix).toBe(false);
		expect(summaryMax).toBeUndefined();
	});
});
