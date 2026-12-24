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
			getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 2000 }),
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
const { handleSessionBeforeCompact, shouldFallbackToSessionModel } = await import("../src/summarise.ts");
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
	it("blocks the direct route before the call and recovers with the session model", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("session summary"));
		const session = createSummariserSession();

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			session,
		);

		expect(compactMock).toHaveBeenCalledTimes(1);
		const [prep, model] = lastCall();
		expect(model).toBe(sessionModel);
		const untouched = prep as unknown as { messagesToSummarize: { role: string }[] };
		expect(untouched.messagesToSummarize).toHaveLength(3);
		expect(untouched.messagesToSummarize[1]?.role).toBe("assistant");
		expect(result?.compaction?.summary).toBe("session summary");
		expect(session.capabilityBlockedRefs.has(`${directScaleDown.provider}/${directScaleDown.id}`)).toBe(true);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("streaming");
		expect(warnings[0]?.message).toContain("Falling back to session model session-provider/session-model");
	});

	it("uses the non-streaming transport with chunk-safe sequential folding for an adapted direct route", async () => {
		const bigDirect = fakeModel("scaledown", "summarize-1", {
			baseUrl: "https://api.scaledown.ai/v1",
			maxTokens: 8_192,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigDirect] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigDirect.provider, modelId: bigDirect.id };
		compactMock.mockResolvedValueOnce(fakeCompactionResult("## Goal\n\nFix the off-by-one error."));
		const session = createSummariserSession();
		session.scaledownTransportProviders.add(bigDirect.provider);

		const result = await handleSessionBeforeCompact(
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
			session,
		);

		expect(compactMock).toHaveBeenCalledTimes(1);
		const [prep, model, , , , , thinking, streamFn, , retry, , , summaryMaxTokens] = lastCall();
		expect(model).toMatchObject({
			provider: "scaledown",
			id: "summarize-1",
			maxTokens: 4_000,
			contextWindow: 120_003,
		});
		expect(thinking).toBe("off");
		expect(retry).toEqual({ enabled: true, maxRetries: 3, baseDelayMs: 2000 });
		expect(summaryMaxTokens).toBe(4_000);
		expect(typeof streamFn).toBe("function");
		const shaped = prep as unknown as {
			messagesToSummarize: { role: string }[];
			turnPrefixMessages: { role: string }[];
			isSplitTurn: boolean;
		};
		expect(shaped.messagesToSummarize.map((m) => m.role)).toEqual(["user", "user", "user"]);
		expect(JSON.stringify(shaped.messagesToSummarize)).not.toContain('"role":"tool');
		expect(shaped.isSplitTurn).toBe(true);
		expect(shaped.turnPrefixMessages).toHaveLength(1);
		expect(result?.compaction?.summary).toContain("off-by-one error");
		expect(session.capabilityBlockedRefs.size).toBe(0);
	});

	it("reports direct chunk diagnostics and falls back when adapted direct compaction hits length", async () => {
		const bigDirect = fakeModel("scaledown", "summarize-1", {
			baseUrl: "https://api.scaledown.ai/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigDirect] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigDirect.provider, modelId: bigDirect.id };
		const session = createSummariserSession();
		session.scaledownTransportProviders.add(bigDirect.provider);
		compactMock.mockRejectedValueOnce(
			new Error("Summarization failed: generation hit the token cap and the summary is incomplete"),
		);
		compactMock.mockResolvedValueOnce(fakeCompactionResult("session fallback summary"));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation(), tokensBefore: 500_000 } as never }),
			context.ctx,
			session,
		);

		expect(result?.compaction?.summary).toBe("session fallback summary");
		expect(compactMock).toHaveBeenCalledTimes(2);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("generation hit the token cap");
		expect(warnings[0]?.message).toContain("500000 tokens, direct chunks at 48000 tokens");
		expect(warnings[0]?.message).toContain("Falling back to session model session-provider/session-model");
	});

	it("still falls back to the session model when an adapted direct call genuinely fails", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: error code: 504"));
		compactMock.mockResolvedValueOnce(fakeCompactionResult("session summary"));
		const session = createSummariserSession();
		session.scaledownTransportProviders.add(directScaleDown.provider);

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			session,
		);

		expect(compactMock).toHaveBeenCalledTimes(2);
		const [, fallbackModel] = lastCall();
		expect(fallbackModel).toBe(sessionModel);
		expect(result?.compaction?.summary).toBe("session summary");
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});

	it("keeps the registry-advertised gateway budget instead of clamping to the direct cap", async () => {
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

	it("blocks the direct route even when a session model is unavailable", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: undefined, cwd });
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("streaming");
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
		expect(result).toEqual({ cancel: true });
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

	it("never sends a direct-route request, so no malformed envelope can be persisted", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("not the documented envelope"));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		// The adapter never sees a direct response; the fallback result is whatever
		// the session model returned, still under the host's own guard.
		expect(result?.compaction?.summary).toBe("not the documented envelope");
		const [, model] = lastCall();
		expect(model).toBe(sessionModel);
	});
});

describe("ScaleDown error mapping", () => {
	it("maps 402 to one credits warning", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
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

	it("blocks the direct route once and keeps recovering silently", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const { context } = setup();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("first fallback"));
		compactMock.mockResolvedValueOnce(fakeCompactionResult("second fallback"));
		const session = createSummariserSession();

		const first = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			session,
		);
		expect(first?.compaction?.summary).toBe("first fallback");
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(session.capabilityBlockedRefs.has(`${directScaleDown.provider}/${directScaleDown.id}`)).toBe(true);
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);

		// Later compactions recover silently: no duplicate banner, still one call.
		const second = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			session,
		);
		expect(second?.compaction?.summary).toBe("second fallback");
		expect(compactMock).toHaveBeenCalledTimes(2);
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});

	it("recovers from a gateway 504 with the session model and unmutated preparation", async () => {
		const bigGateway = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
			contextWindow: 1_000_000,
		});
		const fake = fakeRegistry({ models: [sessionModel, bigGateway] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		hostCompactionModel = { provider: bigGateway.provider, modelId: bigGateway.id };
		const prep = { ...preparation(), tokensBefore: 180_000 } as never;
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 504"));
		compactMock.mockResolvedValueOnce(fakeCompactionResult("session-model summary"));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: prep }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toBe("session-model summary");
		expect(compactMock).toHaveBeenCalledTimes(2);
		const [fallbackPrep, fallbackModel] = lastCall();
		expect(fallbackModel).toBe(sessionModel);
		expect(fallbackPrep).toBe(prep);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("504");
		expect(warnings[0]?.message).toContain("3 messages / 180000 tokens");
		expect(warnings[0]?.message).toContain("session-provider/session-model");
	});

	it("emits one rate-limit warning on 429 after the host's retries are exhausted, then falls back", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 429: Max queue length has been reached"));
		compactMock.mockResolvedValueOnce(fakeCompactionResult("session-model summary"));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toBe("session-model summary");
		expect(compactMock).toHaveBeenCalledTimes(2);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("was rate-limited");
		expect(warnings[0]?.message).toContain("429");
		expect(warnings[0]?.message).toContain("Falling back to session model session-provider/session-model");
	});

	it("does not fall back when the signal aborts during the adapter failure", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const { context } = setup();
		const controller = new AbortController();
		compactMock.mockImplementationOnce(async () => {
			controller.abort();
			throw new Error("Summarization failed: 504");
		});
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never, signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toEqual({ cancel: true });
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications).toHaveLength(0);
	});

	it("returns undefined without throwing when the fallback has no auth", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, gatewayScaleDown], unauthenticated: [sessionModel.provider] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: 504"));
		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: { ...preparation() } as never }),
			context.ctx,
			createSummariserSession(),
		);
		expect(result).toBeUndefined();
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});

	it("maps 422 to one malformed-request warning", async () => {
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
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

describe("shouldFallbackToSessionModel", () => {
	it("requires a ScaleDown or blocked host ref and a healthy distinct session model", () => {
		const registry = fakeRegistry({
			models: [sessionModel, gatewayScaleDown, ordinaryModel],
		}).registry;
		const base = {
			ctxModel: sessionModel,
			failedRef: "openrouter/scaledown/summarize",
			registry,
			capabilityBlockedRefs: new Set<string>(),
		};
		expect(shouldFallbackToSessionModel({ ...base, hostRef: "openrouter/scaledown/summarize" })).toBe(true);
		expect(shouldFallbackToSessionModel({ ...base, hostRef: "cheap-provider/big-output" })).toBe(false);
		expect(shouldFallbackToSessionModel({ ...base, hostRef: undefined })).toBe(false);
		expect(shouldFallbackToSessionModel({ ...base, hostRef: "scaledown-direct/summarize" })).toBe(true);
		expect(
			shouldFallbackToSessionModel({
				...base,
				hostRef: "cheap-provider/big-output",
				capabilityBlockedRefs: new Set(["cheap-provider/big-output"]),
			}),
		).toBe(true);
		expect(
			shouldFallbackToSessionModel({ ...base, ctxModel: undefined, hostRef: "openrouter/scaledown/summarize" }),
		).toBe(false);
		expect(
			shouldFallbackToSessionModel({
				...base,
				ctxModel: gatewayScaleDown,
				hostRef: "openrouter/scaledown/summarize",
			}),
		).toBe(false);
	});
});
