import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Api, Context, Model } from "@bramburn/qi-ai";
import { compact as hostCompact } from "@bramburn/qi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyCompactionError } from "../src/errors.ts";
import { shapeGatewayPreparation, shapeScaleDownGatewayModel } from "../src/providers/scaledown.ts";
import {
	isScaleDownDirectModel,
	REQUEST_TIMEOUT_MS,
	registerScaleDownDirectTransport,
	SCALEDOWN_DIRECT_MAX_TOKENS,
	streamScaleDownDirect,
} from "../src/scaledown-stream.ts";

const SUMMARY_TEXT = "The user asked to fix a failing test; the assistant found an off-by-one error.";
const ENVELOPE = JSON.stringify({
	summary: SUMMARY_TEXT,
	input_chars: 120,
	output_chars: 90,
	latency_ms: 200,
	input_tokens: 30,
	finish_reason: "stop",
	notice: null,
});

interface CapturedRequest {
	url: string;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

type Responder = (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) => void | Promise<void>;

const openServers: Array<() => Promise<void>> = [];

async function startServer(respond: Responder): Promise<{
	baseUrl: string;
	requests: CapturedRequest[];
	close: () => Promise<void>;
}> {
	const requests: CapturedRequest[] = [];
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
			requests.push({ url: req.url ?? "", headers: req.headers, body });
			void respond(req, res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	const close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections?.();
			server.close(() => resolve());
		});
	openServers.push(close);
	return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, close };
}

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	while (openServers.length > 0) {
		await openServers.pop()?.();
	}
});

function directModel(baseUrl: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "summarize",
		name: "ScaleDown summarize",
		api: "openai-completions",
		provider: "scaledown",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8_192,
		...overrides,
	} as Model<Api>;
}

function directContext(text = "Fix the failing test."): Context {
	return {
		systemPrompt: "You summarise conversations.",
		messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 }],
	};
}

async function collect(stream: ReturnType<typeof streamScaleDownDirect>) {
	const events: Array<{ type: string }> = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	return { events, result };
}

describe("streamScaleDownDirect: request shaping", () => {
	it("omits stream/tools/sampling params, caps max_tokens at 4000, and sends bearer auth", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: ENVELOPE }, finish_reason: "stop" }] }));
		});
		const result = await collect(
			streamScaleDownDirect(directModel(server.baseUrl), directContext(), {
				apiKey: "test-key",
				maxTokens: 8_192,
				samplingParams: { temperature: 0.9 },
			}),
		);

		expect(result.result.stopReason).toBe("stop");
		const [request] = server.requests;
		expect(request?.url).toBe("/v1/chat/completions");
		expect(request?.body).not.toHaveProperty("stream");
		expect(request?.body).not.toHaveProperty("tools");
		expect(request?.body).not.toHaveProperty("temperature");
		expect(request?.body).not.toHaveProperty("samplingParams");
		expect(request?.body.model).toBe("summarize");
		expect(request?.body.max_tokens).toBe(SCALEDOWN_DIRECT_MAX_TOKENS);
		expect(request?.headers.authorization).toBe("Bearer test-key");
		const messages = request?.body.messages as Array<{ role: string }>;
		expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
	});

	it("honours a smaller max_tokens", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: ENVELOPE } }] }));
		});
		await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext(), { maxTokens: 64 }));
		expect(server.requests[0]?.body.max_tokens).toBe(64);
	});
});

describe("streamScaleDownDirect: response replay", () => {
	it("unwraps the envelope and emits the summary text with the expected event order", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					choices: [{ message: { content: ENVELOPE }, finish_reason: "stop" }],
					usage: { prompt_tokens: 123, completion_tokens: 45 },
				}),
			);
		});
		const { events, result } = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));

		expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: SUMMARY_TEXT }]);
		expect(result.usage.input).toBe(123);
		expect(result.usage.output).toBe(45);
		expect(result.usage.totalTokens).toBe(168);
	});

	it("maps an outer finish_reason length to stopReason length", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: ENVELOPE }, finish_reason: "length" }] }));
		});
		const { events, result } = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));
		expect(result.stopReason).toBe("length");
		expect(events.at(-1)?.type).toBe("done");
	});

	it("maps an inner finish_reason length to stopReason length even when outer is stop", async () => {
		const truncatedEnvelope = JSON.stringify({ summary: "partial summary", finish_reason: "length" });
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: truncatedEnvelope }, finish_reason: "stop" }] }));
		});
		const { events, result } = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));
		expect(result.stopReason).toBe("length");
		expect(result.content).toEqual([{ type: "text", text: "partial summary" }]);
		expect(events.at(-1)?.type).toBe("done");
	});

	it("fails closed with 422 when the response envelope is malformed", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: "not json" }, finish_reason: "stop" }] }));
		});
		const { result } = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("422:");
		expect(classifyCompactionError(new Error(result.errorMessage ?? ""))).toBe("request");
	});

	it("rejects a response without choices[0].message.content as a request error", async () => {
		const server = await startServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: {} }] }));
		});
		const result = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));
		expect(result.result.stopReason).toBe("error");
		expect(result.result.errorMessage).toContain("422");
	});
});

describe("streamScaleDownDirect: error taxonomy", () => {
	it.each([
		[402, '{"message":"Insufficient credits"}', "billing"],
		[422, '{"message":"malformed request body"}', "request"],
		[504, "gateway timeout", "transient"],
	])("maps HTTP %i to a status-prefixed %s error", async (status, body, expected) => {
		const server = await startServer((_req, res) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(body);
		});
		const { result } = await collect(streamScaleDownDirect(directModel(server.baseUrl), directContext()));
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage?.startsWith(`${status}:`)).toBe(true);
		expect(classifyCompactionError(new Error(result.errorMessage ?? ""))).toBe(expected);
	});
});

describe("streamScaleDownDirect: aborts", () => {
	it("returns an aborted message for a pre-aborted signal without fetching", async () => {
		const fetchSpy = vi.fn();
		const { result } = await collect(
			streamScaleDownDirect(directModel("https://api.scaledown.ai/v1"), directContext(), {
				signal: AbortSignal.abort(),
				fetch: fetchSpy,
			}),
		);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("The operation was aborted.");
		expect(classifyCompactionError(new Error(result.errorMessage ?? ""))).toBe("abort");
	});

	it("returns an aborted message when the signal fires mid-flight", async () => {
		let release!: () => void;
		const arrived = new Promise<void>((resolve) => {
			release = resolve;
		});
		const server = await startServer(async (_req, res) => {
			release();
			await new Promise<void>((resolve) => {
				res.on("close", resolve);
			});
		});
		const controller = new AbortController();
		const pending = collect(
			streamScaleDownDirect(directModel(server.baseUrl), directContext(), { signal: controller.signal }),
		);
		await arrived;
		controller.abort();
		const { result } = await pending;
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("The operation was aborted.");
	});
});

describe("streamScaleDownDirect: timeout", () => {
	it("aborts the request, reports a transient timeout, and removes the signal listener", async () => {
		vi.useFakeTimers();
		const remove = vi.fn();
		const signal = {
			aborted: false,
			addEventListener: vi.fn(),
			removeEventListener: remove,
		} as unknown as AbortSignal;
		const fetchImpl = vi.fn(
			(_url: string, init: { signal: AbortSignal }) =>
				new Promise<Response>((_resolve, reject) => {
					init.signal.addEventListener("abort", () =>
						reject(new DOMException("This operation was aborted", "AbortError")),
					);
				}),
		);

		const pending = collect(
			streamScaleDownDirect(directModel("https://api.scaledown.ai/v1"), directContext(), {
				signal,
				fetch: fetchImpl as unknown as typeof fetch,
			}),
		);
		await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
		const { result } = await pending;
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("request timed out");
		expect(classifyCompactionError(new Error(result.errorMessage))).toBe("transient");
		expect(remove).toHaveBeenCalled();
	});
});

describe("streamScaleDownDirect: empty input", () => {
	it("fails with a request error without fetching", async () => {
		const fetchSpy = vi.fn();
		const { result } = await collect(
			streamScaleDownDirect(directModel("https://api.scaledown.ai/v1"), { messages: [] }, { fetch: fetchSpy }),
		);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("400: no input text");
		expect(classifyCompactionError(new Error(result.errorMessage))).toBe("request");
	});
});

describe("isScaleDownDirectModel", () => {
	it("matches only the api.scaledown.ai direct route", () => {
		expect(
			isScaleDownDirectModel({ id: "summarize", provider: "scaledown", baseUrl: "https://api.scaledown.ai/v1" }),
		).toBe(true);
		expect(
			isScaleDownDirectModel({
				id: "scaledown/summarize",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
			}),
		).toBe(false);
		expect(isScaleDownDirectModel({ id: "summarize", provider: "scaledown" })).toBe(false);
		expect(
			isScaleDownDirectModel({ id: "chat", provider: "scaledown", baseUrl: "https://api.scaledown.ai/v1" }),
		).toBe(false);
	});
});

describe("registerScaleDownDirectTransport", () => {
	const direct = directModel("https://api.scaledown.ai/v1");
	const gateway = directModel("https://openrouter.ai/api/v1", {
		id: "scaledown/summarize",
		provider: "openrouter",
	});
	const ordinary = directModel("https://example.invalid", { id: "chat", provider: "other" });

	it("registers each direct provider once with api + streamSimple and no models override", () => {
		const registerProvider = vi.fn();
		const registry = { getAll: () => [direct, gateway, ordinary] } as never;
		const adapted = registerScaleDownDirectTransport({ registerProvider } as never, registry);

		expect([...adapted]).toEqual(["scaledown"]);
		expect(registerProvider).toHaveBeenCalledTimes(1);
		const [provider, config] = registerProvider.mock.calls[0]!;
		expect(provider).toBe("scaledown");
		expect(config).toMatchObject({ api: "openai-completions" });
		expect(typeof config.streamSimple).toBe("function");
		expect(config).not.toHaveProperty("models");

		const again = registerScaleDownDirectTransport({ registerProvider } as never, registry);
		expect([...again]).toEqual(["scaledown"]);
		expect(registerProvider).toHaveBeenCalledTimes(2);
	});

	it("never throws when registerProvider or enumeration fails", () => {
		const throwing = {
			registerProvider: () => {
				throw new Error("no auth configured");
			},
		};
		expect([...registerScaleDownDirectTransport(throwing, { getAll: () => [direct] } as never)]).toEqual([]);
		expect([
			...registerScaleDownDirectTransport(
				{ registerProvider: vi.fn() } as never,
				{
					getAll: () => {
						throw new Error("registry unavailable");
					},
				} as never,
			),
		]).toEqual([]);
	});
});

describe("streamScaleDownDirect: host sequential folding", () => {
	function largeMessages(count: number, charsPerMessage: number) {
		return Array.from({ length: count }, (_, index) => ({
			role: "user" as const,
			content: [{ type: "text" as const, text: `msg-${index} ${"x".repeat(charsPerMessage)}` }],
			timestamp: index + 1,
		}));
	}

	it("folds multiple chunks sequentially with unwrapped plain-text previousSummary", async () => {
		let call = 0;
		const server = await startServer((_req, res) => {
			call += 1;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					choices: [
						{
							message: { content: JSON.stringify({ summary: `Chunk ${call} summary.`, finish_reason: "stop" }) },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				}),
			);
		});

		// 6 messages x ~60k chars (~15k tokens each = ~90k tokens total) with 20k chunk target -> multiple chunks.
		const model = shapeScaleDownGatewayModel(directModel(server.baseUrl, { maxTokens: 4_000 }), "20000");
		const rawPreparation = {
			firstKeptEntryId: "entry-kept",
			messagesToSummarize: largeMessages(6, 60_000),
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 90_000,
			previousSummary: undefined,
			fileOps: { read: new Set(["src/a.ts"]), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		};
		const shaped = shapeGatewayPreparation(rawPreparation as never, model, "20000");

		const result = await hostCompact(
			shaped.preparation,
			model,
			"test-key",
			undefined,
			undefined,
			undefined,
			"off",
			streamScaleDownDirect,
			undefined,
			undefined,
			undefined,
			false,
			4_000,
		);

		expect(server.requests.length).toBeGreaterThanOrEqual(2);
		const secondUserMsg = (server.requests[1]?.body.messages as Array<{ role: string; content: string }>).find(
			(m) => m.role === "user",
		);
		expect(secondUserMsg?.content).toContain("<previous-summary>\nChunk 1 summary.\n</previous-summary>");
		expect(secondUserMsg?.content).not.toContain('"finish_reason"');
		expect(result.summary).toContain(`Chunk ${server.requests.length} summary.`);
		expect(result.summary).toContain("<read-files>\nsrc/a.ts\n</read-files>");
	});

	it("triggers host split-and-retry when a chunk returns inner finish_reason length", async () => {
		let call = 0;
		const server = await startServer((_req, res) => {
			call += 1;
			res.writeHead(200, { "content-type": "application/json" });
			// First call hits inner length with outer stop -> host splits the chunk in half and retries.
			const envelope =
				call === 1
					? JSON.stringify({ summary: "truncated chunk", finish_reason: "length" })
					: JSON.stringify({ summary: `Recovered part ${call}.`, finish_reason: "stop" });
			res.end(
				JSON.stringify({
					choices: [{ message: { content: envelope }, finish_reason: "stop" }],
					usage: { prompt_tokens: 100, completion_tokens: 20 },
				}),
			);
		});

		const model = shapeScaleDownGatewayModel(directModel(server.baseUrl, { maxTokens: 4_000 }), "20000");
		const rawPreparation = {
			firstKeptEntryId: "entry-kept",
			messagesToSummarize: largeMessages(4, 12_000),
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 12_000,
			previousSummary: undefined,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		};
		const shaped = shapeGatewayPreparation(rawPreparation as never, model, "20000");

		const result = await hostCompact(
			shaped.preparation,
			model,
			"test-key",
			undefined,
			undefined,
			undefined,
			"off",
			streamScaleDownDirect,
			undefined,
			undefined,
			undefined,
			false,
			4_000,
		);

		// 1 initial truncated attempt + 2 split halves = 3 calls.
		expect(server.requests).toHaveLength(3);
		const thirdUserMsg = (server.requests[2]?.body.messages as Array<{ role: string; content: string }>).find(
			(m) => m.role === "user",
		);
		expect(thirdUserMsg?.content).toContain("<previous-summary>\nRecovered part 2.\n</previous-summary>");
		expect(result.summary).toBe("Recovered part 3.");
	});
});
