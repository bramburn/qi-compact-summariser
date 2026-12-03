import { describe, expect, it } from "vitest";
import {
	flattenMessagesForGateway,
	flattenTranscript,
	hostChunkBudget,
	isScaleDownSummariser,
	isUnsupportedScaleDownDirect,
	resolveScaleDownBudget,
	resolveScaleDownGatewayChunkTokens,
	SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS,
	SCALEDOWN_GATEWAY_CHUNK_TOKENS,
	SCALEDOWN_MIN_CHUNK_TOKENS,
	scaleDownRoute,
	shapeGatewayPreparation,
	shapePreparationForPlainText,
	shapeScaleDownGatewayModel,
	shapeScaleDownModel,
	splitOversizedText,
	unwrapScaleDownSummary,
} from "../src/providers/scaledown.ts";

/**
 * Fixtures copied from the documented API examples, so envelope drift fails a
 * test instead of corrupting a persisted summary (ADR-0009).
 *
 * https://docs.scaledown.ai/api-reference/summarize.md
 */
const DOCUMENTED_ENVELOPE = JSON.stringify({
	summary: "The user asked to fix a failing test. The assistant read the file and found an off-by-one error.",
	input_chars: 120,
	output_chars: 96,
	latency_ms: 420,
	input_tokens: 30,
	finish_reason: "stop",
	notice: null,
	ocr_text: null,
});

/**
 * Pinned from https://openrouter.ai/api/v1/models/scaledown/summarize/endpoints
 * `max_completion_tokens: 4000`, `context_length: 1000000`,
 * `supported_parameters: ["max_tokens"]`.
 */
const OPENROUTER_ADVERTISED_OUTPUT = 4000;

const direct = { id: "summarize-1", provider: "scaledown", baseUrl: "https://api.scaledown.ai/v1" };
const gateway = {
	id: "scaledown/summarize",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	maxTokens: OPENROUTER_ADVERTISED_OUTPUT,
};

describe("isScaleDownSummariser", () => {
	it("matches direct and gateway ScaleDown models", () => {
		expect(isScaleDownSummariser(direct)).toBe(true);
		expect(isScaleDownSummariser({ id: "summarize", provider: "scaledown-direct" })).toBe(true);
		expect(isScaleDownSummariser(gateway)).toBe(true);
		expect(isScaleDownSummariser({ id: "openrouter/scaledown/summarize-1", provider: "openrouter" })).toBe(true);
	});

	it("rejects unrelated models", () => {
		expect(isScaleDownSummariser({ id: "gpt-5", provider: "openai", baseUrl: "https://api.openai.com/v1" })).toBe(
			false,
		);
		expect(isScaleDownSummariser({ id: "summarize", provider: "openai" })).toBe(false);
		expect(isScaleDownSummariser({ id: "claude-sonnet", provider: "anthropic" })).toBe(false);
	});
});

describe("scaleDownRoute", () => {
	it("classifies the direct API and known gateways", () => {
		expect(scaleDownRoute(direct)).toBe("direct");
		expect(scaleDownRoute({ id: "summarize", provider: "scaledown" })).toBe("direct");
		expect(scaleDownRoute(gateway)).toBe("gateway");
		expect(scaleDownRoute({ id: "scaledown/summarize", provider: "kilo", baseUrl: "https://kilo.ai/v1" })).toBe(
			"gateway",
		);
	});

	it("treats a scaledown provider pointed at OpenRouter as a gateway", () => {
		expect(
			scaleDownRoute({
				id: "scaledown/summarize",
				provider: "scaledown",
				baseUrl: "https://openrouter.ai/api/v1",
			}),
		).toBe("gateway");
	});
});

describe("resolveScaleDownBudget", () => {
	it("clamps the direct route to 1000 even when the registry advertises more", () => {
		expect(SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS).toBe(1000);
		expect(resolveScaleDownBudget({ ...direct, maxTokens: 8192 })).toBe(1000);
		expect(resolveScaleDownBudget({ ...direct, maxTokens: 400 })).toBe(400);
	});

	it("keeps the registry-advertised budget on gateway routes", () => {
		expect(resolveScaleDownBudget(gateway)).toBe(OPENROUTER_ADVERTISED_OUTPUT);
		expect(resolveScaleDownBudget({ ...gateway, maxTokens: 16384 })).toBe(16384);
	});

	it("falls back to 1000 when no budget is advertised", () => {
		expect(resolveScaleDownBudget({ ...direct, maxTokens: 0 })).toBe(1000);
		expect(resolveScaleDownBudget({ ...gateway, maxTokens: undefined })).toBe(1000);
	});
});

describe("shapeScaleDownModel", () => {
	it("sets the route budget and clears unsupported sampling parameters", () => {
		const shaped = shapeScaleDownModel({
			...gateway,
			samplingParams: { temperature: 0.2, topP: 0.9 },
			contextWindow: 1_000_000,
		});
		expect(shaped.maxTokens).toBe(OPENROUTER_ADVERTISED_OUTPUT);
		expect(shaped.samplingParams).toBeUndefined();
		expect(shaped.contextWindow).toBe(1_000_000);
	});
});

describe("unwrapScaleDownSummary", () => {
	it("returns the parsed summary, not the raw envelope", () => {
		const result = unwrapScaleDownSummary(DOCUMENTED_ENVELOPE);
		expect(result).toEqual({
			ok: true,
			summary: "The user asked to fix a failing test. The assistant read the file and found an off-by-one error.",
			truncated: false,
			notice: undefined,
		});
	});

	it("preserves the host-appended file-operation suffix", () => {
		const suffix = "\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\n</modified-files>";
		const result = unwrapScaleDownSummary(`${DOCUMENTED_ENVELOPE}${suffix}`);
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.summary.endsWith(suffix)).toBe(true);
			expect(result.summary.startsWith("The user asked")).toBe(true);
		}
	});

	it("treats an inner finished_reason of length as truncated even when the outer reason is stop", () => {
		const result = unwrapScaleDownSummary(JSON.stringify({ summary: "partial", finish_reason: "length" }));
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.truncated).toBe(true);
	});

	it("fails closed on malformed content", () => {
		for (const raw of ["not json", "{}", JSON.stringify({ summary: "" }), JSON.stringify({ summary: 42 }), "{"]) {
			const result = unwrapScaleDownSummary(raw);
			expect(result.ok).toBe(false);
		}
	});

	it("handles braces and escapes inside the summary string", () => {
		const summary = 'Fixed {nested} braces and a \\"quote\\" in the text.';
		const result = unwrapScaleDownSummary(JSON.stringify({ summary, finish_reason: "stop" }));
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.summary).toBe(summary);
	});
});

describe("flattenTranscript", () => {
	it("renders tool calls and results as labelled text with no tool roles", () => {
		const text = flattenTranscript([
			{ role: "system", content: "You summarise." },
			{ role: "user", content: [{ type: "text", text: "Fix the failing test." }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I will read the file." },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "export const a = 1;" }],
				isError: false,
			},
		]);
		expect(text).toContain("[user]\nFix the failing test.");
		expect(text).toContain("[assistant]\nI will read the file.");
		expect(text).toContain('[assistant called read]\n{"path":"src/a.ts"}');
		expect(text).toContain("[tool result: read]\nexport const a = 1;");
		expect(text).not.toContain("You summarise.");
		expect(text).not.toContain('"role":"tool');
	});

	it("returns an empty string for an empty transcript and skips unusable content", () => {
		expect(flattenTranscript([])).toBe("");
		expect(flattenTranscript([{ role: "assistant", content: [{ type: "image" }] }])).toContain("[image omitted]");
		expect(flattenTranscript([{ role: "assistant", content: [{ type: "audio" }] }])).toContain(
			"[unsupported content omitted]",
		);
	});
});

describe("shapePreparationForPlainText", () => {
	it("replaces the message lists with one user message and preserves host fields", () => {
		const preparation = {
			firstKeptEntryId: "entry-2",
			messagesToSummarize: [{ role: "user", content: "old" }],
			turnPrefixMessages: [{ role: "user", content: "prefix" }],
			isSplitTurn: true,
			tokensBefore: 42,
			previousSummary: undefined,
			fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set() },
			settings: { reserveTokens: 16384 },
		} as unknown as Parameters<typeof shapePreparationForPlainText>[0];
		const shaped = shapePreparationForPlainText(preparation, "[user]\nhello") as unknown as typeof preparation;
		expect(shaped.messagesToSummarize).toHaveLength(1);
		expect(shaped.messagesToSummarize[0]).toMatchObject({ role: "user" });
		expect(shaped.turnPrefixMessages).toEqual([]);
		expect(shaped.isSplitTurn).toBe(false);
		expect(shaped.firstKeptEntryId).toBe("entry-2");
		expect(shaped.tokensBefore).toBe(42);
		expect(shaped.fileOps).toBe(preparation.fileOps);
		expect(shaped.settings).toBe(preparation.settings);
	});

	it("unwraps an old envelope-shaped previous summary and leaves plain text alone", () => {
		const base = {
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { reserveTokens: 16384 },
		} as unknown as Parameters<typeof shapePreparationForPlainText>[0];
		const withEnvelope = shapePreparationForPlainText(
			{ ...base, previousSummary: JSON.stringify({ summary: "old summary", finish_reason: "stop" }) },
			"x",
		) as unknown as { previousSummary?: string };
		expect(withEnvelope.previousSummary).toBe("old summary");
		const withPlain = shapePreparationForPlainText({ ...base, previousSummary: "plain" }, "x") as unknown as {
			previousSummary?: string;
		};
		expect(withPlain.previousSummary).toBe("plain");
	});
});

describe("flattenMessagesForGateway", () => {
	const transcript = [
		{ role: "system", content: [{ type: "text", text: "sys" }], timestamp: 0 },
		{ role: "user", content: [{ type: "text", text: "Fix the failing test." }], timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Reading the file." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
			],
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
		{ role: "assistant", content: [{ type: "text", text: "   " }], timestamp: 4 },
	];

	it("preserves message count and order minus system/empty messages", () => {
		const flattened = flattenMessagesForGateway(transcript);
		expect(flattened).toHaveLength(3);
		expect(flattened.map((m) => m.role)).toEqual(["user", "user", "user"]);
		expect(flattened.map((m) => (m as { timestamp: number }).timestamp)).toEqual([1, 2, 3]);
	});

	it("never emits tool/toolResult roles and renders tools as text", () => {
		const flattened = flattenMessagesForGateway(transcript);
		expect(JSON.stringify(flattened)).not.toContain('"role":"tool');
		expect(JSON.stringify(flattened)).not.toContain('"type":"toolCall"');
		expect(JSON.stringify(flattened)).toContain("assistant called read");
		expect(JSON.stringify(flattened)).toContain("tool result: read");
		expect(JSON.stringify(flattened)).toContain("export const a = 1;");
	});

	it("drops messages that render to nothing", () => {
		const flattened = flattenMessagesForGateway([
			{ role: "assistant", content: [{ type: "text", text: "" }], timestamp: 1 },
			{ role: "toolResult", toolName: "read", content: [], timestamp: 2 },
			{ role: "user", content: [{ type: "text", text: "kept" }], timestamp: 3 },
		]);
		expect(flattened).toHaveLength(1);
		expect(JSON.stringify(flattened)).toContain("kept");
	});
});

describe("resolveScaleDownGatewayChunkTokens", () => {
	const million = { ...gateway, contextWindow: 1_000_000 };
	const small = { ...gateway, contextWindow: 32_000 };

	it("defaults to 48000 input tokens per chunk", () => {
		expect(resolveScaleDownGatewayChunkTokens(gateway, undefined)).toBe(SCALEDOWN_GATEWAY_CHUNK_TOKENS);
		expect(resolveScaleDownGatewayChunkTokens(million, "")).toBe(SCALEDOWN_GATEWAY_CHUNK_TOKENS);
	});

	it("honours a finite override below the host ceiling", () => {
		expect(resolveScaleDownGatewayChunkTokens(million, "80000")).toBe(80_000);
		expect(resolveScaleDownGatewayChunkTokens(million, "1000")).toBe(SCALEDOWN_MIN_CHUNK_TOKENS);
	});

	it("ignores malformed overrides and never exceeds the host ceiling", () => {
		expect(resolveScaleDownGatewayChunkTokens(million, "nonsense")).toBe(SCALEDOWN_GATEWAY_CHUNK_TOKENS);
		expect(resolveScaleDownGatewayChunkTokens(million, "-5")).toBe(SCALEDOWN_GATEWAY_CHUNK_TOKENS);
		// A 32k registry window yields floor(32000 * 0.4) = 12800, which the host
		// floors back to its 20k minimum, so the ceiling is 20k.
		expect(resolveScaleDownGatewayChunkTokens(small, "48000")).toBe(20_000);
	});
});

describe("hostChunkBudget", () => {
	it("mirrors qi's formula (0.4 * window, clamped to 20k..100k)", () => {
		expect(hostChunkBudget(120_000)).toBe(48_000);
		expect(hostChunkBudget(1_000_000)).toBe(100_000);
		expect(hostChunkBudget(32_000)).toBe(20_000);
	});
});

describe("shapeScaleDownGatewayModel", () => {
	it("lowers contextWindow so the host's 0.4 formula yields 48000, keeping the budget", () => {
		const shaped = shapeScaleDownGatewayModel({
			...gateway,
			maxTokens: OPENROUTER_ADVERTISED_OUTPUT,
			contextWindow: 1_000_000,
		});
		expect(shaped.contextWindow).toBe(120_003);
		expect(hostChunkBudget(shaped.contextWindow ?? 0)).toBe(48_001);
		expect(shaped.maxTokens).toBe(OPENROUTER_ADVERTISED_OUTPUT);
		expect(shaped.provider).toBe("openrouter");
	});

	it("honours the env override and never raises a smaller registry window", () => {
		const shaped = shapeScaleDownGatewayModel({ ...gateway, contextWindow: 1_000_000 }, "80000");
		expect(shaped.contextWindow).toBe(200_003);
		const small = shapeScaleDownGatewayModel({ ...gateway, contextWindow: 60_000 }, "80000");
		expect(small.contextWindow).toBe(60_000);
	});
});

describe("isUnsupportedScaleDownDirect", () => {
	it("is true only for the direct ScaleDown route", () => {
		expect(isUnsupportedScaleDownDirect(direct)).toBe(true);
		expect(isUnsupportedScaleDownDirect(gateway)).toBe(false);
		expect(isUnsupportedScaleDownDirect({ id: "big-output", provider: "cheap-provider" })).toBe(false);
	});
});

describe("splitOversizedText", () => {
	it("splits long text on newline boundaries within the limit", () => {
		const text = Array.from({ length: 400 }, (_, index) => `line ${index} ${"x".repeat(40)}`).join("\n");
		const parts = splitOversizedText(text, 10_000);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts) expect(part.length).toBeLessThanOrEqual(10_000);
		expect(parts.join("\n")).toBe(text);
	});

	it("returns the whole text when it fits, and nothing for empty text", () => {
		expect(splitOversizedText("short", 100)).toEqual(["short"]);
		expect(splitOversizedText("   ", 100)).toEqual([]);
	});
});

describe("shapeGatewayPreparation", () => {
	const preparation = {
		messagesToSummarize: [
			{ role: "user", content: [{ type: "text", text: "Fix the test." }], timestamp: 1 },
			{
				role: "toolResult",
				toolCallId: "c",
				toolName: "read",
				content: [{ type: "text", text: "x" }],
				isError: false,
				timestamp: 2,
			},
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		previousSummary: "prior",
		tokensBefore: 100,
		firstKeptEntryId: "entry-2",
	};

	it("flattens without mutating the input and reports the chunk target", () => {
		const shaped = shapeGatewayPreparation(preparation as never, { ...gateway, contextWindow: 1_000_000 });
		expect(shaped.chunkTokens).toBe(48_000);
		expect(shaped.segmentChars).toBe(96_000);
		expect(shaped.empty).toBe(false);
		expect(shaped.preparation.messagesToSummarize).toHaveLength(2);
		expect(shaped.preparation.previousSummary).toBe("prior");
		expect(preparation.messagesToSummarize).toHaveLength(2);
		expect(JSON.stringify(preparation)).toContain('"role":"toolResult"');
		expect(JSON.stringify(shaped.preparation.messagesToSummarize)).not.toContain('"role":"toolResult"');
	});

	it("segments a giant tool result into several [part i/n] messages", () => {
		const giant = Array.from({ length: 5000 }, (_, index) => `line ${index} ${"y".repeat(40)}`).join("\n");
		const shaped = shapeGatewayPreparation(
			{
				...preparation,
				messagesToSummarize: [
					{
						role: "toolResult",
						toolCallId: "c",
						toolName: "read",
						content: [{ type: "text", text: giant }],
						isError: false,
						timestamp: 1,
					},
				],
			} as never,
			{ ...gateway, contextWindow: 1_000_000 },
		);
		expect(shaped.preparation.messagesToSummarize.length).toBeGreaterThanOrEqual(3);
		const texts = shaped.preparation.messagesToSummarize.map(
			(m) => (m as { content: { text: string }[] }).content[0]?.text ?? "",
		);
		for (const text of texts) expect(text.length).toBeLessThanOrEqual(96_000);
		expect(texts[0]).toContain("[part 1/");
		expect(texts.every((text) => text.includes("line "))).toBe(true);
	});
});
