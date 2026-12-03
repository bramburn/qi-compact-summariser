import { describe, expect, it } from "vitest";
import {
	flattenTranscript,
	isScaleDownSummariser,
	resolveScaleDownBudget,
	SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS,
	scaleDownRoute,
	shapePreparationForPlainText,
	shapeScaleDownModel,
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
