import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-direct-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-direct-cwd-"));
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
const { handleCompactModelCommand } = await import("../src/command.ts");
const {
	createScaleDownDirectStreamFn,
	createScaleDownDirectTransport,
	joinChunkMessages,
	resolveScaleDownChunkTokens,
	resolveScaleDownDirectMode,
	resolveScaleDownModelId,
	resolveScaleDownTimeoutMs,
	synthesizeAssistantMessage,
} = await import("../src/scaledown-direct.ts");
const { resolveChunkFloor, resolveChunkLadder } = await import("../src/providers/scaledown.ts");

import type { ExtensionCommandContext } from "@bramburn/qi-coding-agent";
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

const ENVELOPE = JSON.stringify({
	summary: "## Goal\n\nFix the failing test.",
	input_chars: 120,
	output_chars: 30,
	latency_ms: 200,
	input_tokens: 30,
	finish_reason: "stop",
	notice: null,
	ocr_text: null,
});

beforeEach(async () => {
	compactMock.mockReset();
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

function chatResponse(envelope: string, finishReason = "stop") {
	return new Response(
		JSON.stringify({
			model: "summarize-1",
			choices: [{ finish_reason: finishReason, message: { role: "assistant", content: envelope } }],
			usage: { prompt_tokens: 30, completion_tokens: 10 },
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

function fiveMessages() {
	return [
		{ role: "user", content: [{ type: "text", text: "ALPHA fix the test" }], timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "text", text: "bravo reading src/a.ts" }],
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
			stopReason: "stop",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "charlie export const a = 1;" }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: [{ type: "text", text: "delta run the test" }], timestamp: 4 },
		{ role: "assistant", content: [{ type: "text", text: "echo all tests pass" }], timestamp: 5 },
	];
}

function preparation(messages = fiveMessages(), tokensBefore = 120_000) {
	return { messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore };
}

describe("ScaleDown direct transport (WP-1)", () => {
	it("sends exactly one user message, joins every chunk message, and never sends stream", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), init: init ?? {} });
			return chatResponse(ENVELOPE);
		}) as unknown as typeof fetch;
		const transport = createScaleDownDirectTransport({ apiKey: "secret-key", fetchImpl });
		const response = await transport({
			modelId: "summarize-1",
			instructions: "You summarise conversations.",
			text: "ALPHA\n\nbravo\n\ncharlie",
			maxOutputTokens: 9_000,
			signal: new AbortController().signal,
		});

		expect(response.envelopeText).toBe(ENVELOPE);
		const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
		expect(calls[0]?.url).toBe("https://api.scaledown.ai/v1/chat/completions");
		expect(Object.keys(body)).not.toContain("stream");
		expect(Object.keys(body)).not.toContain("temperature");
		expect(Object.keys(body)).not.toContain("top_p");
		expect(Object.keys(body)).not.toContain("document");
		expect(body.max_tokens).toBe(4000);
		expect(body.messages).toEqual([
			{ role: "system", content: "You summarise conversations." },
			{ role: "user", content: "ALPHA\n\nbravo\n\ncharlie" },
		]);
		expect((calls[0]?.init.headers as Record<string, string>)["x-api-key"]).toBe("secret-key");
	});

	it("retries a 429 once at the same request, then succeeds", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
			return chatResponse(ENVELOPE);
		}) as unknown as typeof fetch;
		const transport = createScaleDownDirectTransport({ apiKey: "k", fetchImpl });
		const response = await transport({
			modelId: "summarize-1",
			instructions: undefined,
			text: "one message",
			maxOutputTokens: 64,
			signal: new AbortController().signal,
		});
		expect(calls).toBe(2);
		expect(response.envelopeText).toBe(ENVELOPE);
	});

	it("maps a client timeout to a 504-class error instead of an abort", async () => {
		const fetchImpl = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		const transport = createScaleDownDirectTransport({ apiKey: "k", fetchImpl, timeoutMs: 30_000 });
		await expect(
			transport({
				modelId: "summarize-1",
				instructions: undefined,
				text: "one message",
				maxOutputTokens: 64,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow(/504.*timed out/);
	});

	it("streamFn joins all host messages into one user message (WP-2)", async () => {
		let body: Record<string, unknown> | undefined;
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return chatResponse(ENVELOPE);
		}) as unknown as typeof fetch;
		const streamFn = createScaleDownDirectStreamFn(createScaleDownDirectTransport({ apiKey: "k", fetchImpl }), {
			modelId: "summarize-1",
		});
		const stream = await streamFn(
			directScaleDown as never,
			{ messages: fiveMessages() } as never,
			{ maxTokens: 4000, signal: new AbortController().signal } as never,
		);
		const message = await stream.result();
		expect(body?.messages).toHaveLength(1);
		const only = (body?.messages as Array<{ role: string; content: string }>)[0];
		expect(only?.role).toBe("user");
		expect(only?.content).toContain("ALPHA");
		expect(only?.content).toContain("bravo");
		expect(only?.content).toContain("charlie");
		expect(only?.content).toContain("delta");
		expect(only?.content).toContain("echo");
		expect(JSON.stringify(body)).not.toContain("toolResult");
		expect(message.content[0]).toMatchObject({ type: "text", text: ENVELOPE });
	});

	it("surfaces the inner finish_reason through stopReason (WP-3, C5)", async () => {
		const transport = createScaleDownDirectTransport({
			apiKey: "k",
			fetchImpl: (async () =>
				chatResponse(
					JSON.stringify({ summary: "partial", finish_reason: "length" }),
					"stop",
				)) as unknown as typeof fetch,
		});
		const response = await transport({
			modelId: "summarize-1",
			instructions: undefined,
			text: "one message",
			maxOutputTokens: 4000,
			signal: new AbortController().signal,
		});
		expect(synthesizeAssistantMessage(directScaleDown as never, response).stopReason).toBe("length");
	});

	it("joinChunkMessages keeps text parts and ignores empty content", () => {
		expect(joinChunkMessages({ messages: fiveMessages() } as never)).toContain("charlie");
	});
});

describe("ScaleDown direct mode and ladder (WP-4)", () => {
	it("defaults ON only for ScaleDown with a resolvable key", () => {
		delete process.env.QI_SCALEDOWN_DIRECT;
		expect(resolveScaleDownDirectMode(sessionModel, "key")).toBe("off");
		expect(resolveScaleDownDirectMode(directScaleDown, undefined)).toBe("off");
		expect(resolveScaleDownDirectMode(directScaleDown, "key")).toBe("direct");
		expect(resolveScaleDownDirectMode(gatewayScaleDown, "key")).toBe("direct");
		process.env.QI_SCALEDOWN_DIRECT = "off";
		expect(resolveScaleDownDirectMode(directScaleDown, "key")).toBe("off");
	});

	it("uses [start, start/2, floor], deduped and clamped", () => {
		expect(resolveChunkLadder(48_000, 16_000)).toEqual([48_000, 24_000, 16_000]);
		expect(resolveChunkLadder(24_000, 16_000)).toEqual([24_000, 16_000]);
		expect(resolveChunkLadder(16_000, 16_000)).toEqual([16_000]);
		expect(resolveChunkLadder(48_000, 8_000)).toEqual([48_000, 24_000, 8_000]);
	});

	it("resolves configurable chunk target, floor, and timeout within bounds", () => {
		expect(resolveScaleDownChunkTokens(directScaleDown, "32000")).toBe(32_000);
		expect(resolveChunkFloor("8000")).toBe(8_000);
		expect(resolveChunkFloor("1")).toBe(4_000);
		expect(resolveScaleDownTimeoutMs("120000")).toBe(120_000);
		expect(resolveScaleDownTimeoutMs("1")).toBe(30_000);
		expect(resolveScaleDownTimeoutMs("99999999")).toBe(900_000);
		expect(resolveScaleDownModelId("summarize")).toBe("summarize");
		expect(resolveScaleDownModelId("bogus")).toBe("summarize-1");
	});
});

describe("direct adapter integration", () => {
	beforeEach(() => {
		process.env.SCALEDOWN_API_KEY = "test-key";
		delete process.env.QI_SCALEDOWN_DIRECT;
	});

	it("coalesces a five-message span into one HTTP request", async () => {
		let capturedBody: { messages: unknown[] } | undefined;
		const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body)) as { messages: unknown[] };
			return chatResponse(ENVELOPE);
		});
		vi.stubGlobal("fetch", fetchMock);
		compactMock.mockImplementation(
			async (
				prep: unknown,
				model: unknown,
				_key: unknown,
				_headers: unknown,
				_ci: unknown,
				_sig: unknown,
				_think: unknown,
				streamFn: unknown,
			) => {
				const stream = await (
					streamFn as (
						...args: unknown[]
					) => Promise<{ result: () => Promise<{ content: Array<{ text: string }> }> }>
				)(
					model,
					{ messages: (prep as { messagesToSummarize: unknown[] }).messagesToSummarize },
					{ maxTokens: 4000, signal: new AbortController().signal },
				);
				const message = await stream.result();
				return fakeCompactionResult(message.content[0]!.text);
			},
		);
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const session = createSummariserSession();

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: preparation() as never }),
			context.ctx,
			session,
		);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(capturedBody?.messages).toHaveLength(1);
		expect(result?.compaction?.summary).toContain("## Goal");
		vi.unstubAllGlobals();
	});

	it("uses SCALEDOWN_API_KEY even when the host registry has no auth for the model", async () => {
		const fetchMock = vi.fn(async () => chatResponse(ENVELOPE));
		vi.stubGlobal("fetch", fetchMock);
		compactMock.mockImplementation(
			async (
				_prep: unknown,
				model: unknown,
				apiKey: unknown,
				_h: unknown,
				_ci: unknown,
				_sig: unknown,
				_t: unknown,
				streamFn: unknown,
			) => {
				expect(apiKey).toBe("test-key");
				const stream = await (
					streamFn as (
						...args: unknown[]
					) => Promise<{ result: () => Promise<{ content: Array<{ text: string }> }> }>
				)(model, { messages: fiveMessages() }, { maxTokens: 4000, signal: new AbortController().signal });
				const message = await stream.result();
				return fakeCompactionResult(message.content[0]!.text);
			},
		);
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fake = fakeRegistry({
			models: [sessionModel, directScaleDown],
			unauthenticated: [directScaleDown.provider],
		});
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: preparation() as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toContain("## Goal");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});

	it("warns about the hard 4000 cap when the inner envelope is length", async () => {
		const lengthEnvelope = JSON.stringify({ summary: "partial", finish_reason: "length" });
		const fetchMock = vi.fn(async () => chatResponse(lengthEnvelope));
		vi.stubGlobal("fetch", fetchMock);
		compactMock.mockImplementation(
			async (
				_prep: unknown,
				model: unknown,
				_key: unknown,
				_h: unknown,
				_ci: unknown,
				_sig: unknown,
				_t: unknown,
				streamFn: unknown,
			) => {
				const stream = await (
					streamFn as (...args: unknown[]) => Promise<{ result: () => Promise<{ stopReason: string }> }>
				)(model, { messages: fiveMessages() }, { maxTokens: 4000, signal: new AbortController().signal });
				const message = await stream.result();
				if (message.stopReason === "length") {
					throw new Error("Summarization failed: generation hit the token cap and the summary is incomplete");
				}
				return fakeCompactionResult(lengthEnvelope);
			},
		);
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: preparation() as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("documented 4000-token");
		vi.unstubAllGlobals();
	});

	it("retries a gateway 429 once at the same rung before shrinking", async () => {
		process.env.QI_SCALEDOWN_DIRECT = "off";
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, gatewayScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		compactMock
			.mockRejectedValueOnce(new Error("Summarization failed: 429 rate limited"))
			.mockRejectedValueOnce(new Error("Summarization failed: 429 rate limited"))
			.mockResolvedValueOnce(fakeCompactionResult(ENVELOPE));

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation: preparation() as never }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result?.compaction?.summary).toContain("Fix the failing test");
		expect(compactMock).toHaveBeenCalledTimes(3);
		const windows = compactMock.mock.calls.map((call) => (call[1] as { contextWindow?: number }).contextWindow);
		expect(windows[0]).toBe(windows[1]);
		expect(windows[2]).toBeLessThan(windows[0]!);
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(0);
	});
});

describe("/compact-model direct status and test (WP-3)", () => {
	beforeEach(() => {
		process.env.SCALEDOWN_API_KEY = "test-key";
		delete process.env.QI_SCALEDOWN_DIRECT;
	});

	it("status names the direct route, model, chunk target, timeout, and hard cap", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const session = createSummariserSession();
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, session);
		const text = context.notifications.map((n) => n.message).join("\n");
		expect(text).toContain("ScaleDown route: direct");
		expect(text).toContain("model summarize-1");
		expect(text).toContain("output cap 4000");
		expect(text).toContain("per-request timeout");
		expect(text).not.toContain("rejects streaming");
		expect(text).not.toContain("reads only the LAST user message");
	});

	it("status warns that the gateway drops earlier segments (X2)", async () => {
		process.env.QI_SCALEDOWN_DIRECT = "off";
		hostCompactionModel = { provider: gatewayScaleDown.provider, modelId: gatewayScaleDown.id };
		const fake = fakeRegistry({ models: [sessionModel, gatewayScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		await handleCompactModelCommand("status", context.ctx as ExtensionCommandContext, createSummariserSession());
		const text = context.notifications.map((n) => n.message).join("\n");
		expect(text).toContain("reads only the LAST user message");
		expect(text).toContain("SCALEDOWN_API_KEY");
	});

	it("allows selecting the direct ref when the adapter is enabled and states its limits", async () => {
		hostCompactionModel = undefined;
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const session = createSummariserSession();
		await handleCompactModelCommand("scaledown/summarize-1", context.ctx as ExtensionCommandContext, session);
		const text = context.notifications.map((n) => n.message).join("\n");
		expect(text).toContain("works only through this extension's non-streaming adapter");
		expect(text).toContain("Compaction model set to scaledown/summarize-1");
	});

	it("probes the free models endpoint then the summarize route without persisting", async () => {
		hostCompactionModel = { provider: directScaleDown.provider, modelId: directScaleDown.id };
		const fetchMock = vi.fn(async (url: string | URL | Request) => {
			if (String(url).endsWith("/v1/models")) {
				return new Response(JSON.stringify({ data: [{ id: "summarize" }, { id: "summarize-1" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return chatResponse(ENVELOPE);
		});
		vi.stubGlobal("fetch", fetchMock);
		const fake = fakeRegistry({ models: [sessionModel, directScaleDown] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		await handleCompactModelCommand("test", context.ctx as ExtensionCommandContext, createSummariserSession());

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/v1/models");
		const text = context.notifications.map((n) => n.message).join("\n");
		expect(text).toContain("summarize listed");
		expect(text).toContain("envelope parsed");
		expect(text).toContain("structured format preserved");
		expect(hostCompactionModel).toEqual({ provider: "scaledown", modelId: "summarize-1" });
		vi.unstubAllGlobals();
	});
});
