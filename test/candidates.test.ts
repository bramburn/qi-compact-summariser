import { describe, expect, it } from "vitest";
import {
	buildSelectOptions,
	candidateLabel,
	collectCandidates,
	filterCandidates,
	formatTokens,
	summaryBudget,
} from "../src/candidates.ts";
import { fakeModel, fakeRegistry } from "./helpers.ts";

describe("formatTokens", () => {
	it("renders thousands and millions compactly", () => {
		expect(formatTokens(512)).toBe("512");
		expect(formatTokens(8_192)).toBe("8.2k");
		expect(formatTokens(128_000)).toBe("128k");
		expect(formatTokens(1_000_000)).toBe("1M");
		expect(formatTokens(0)).toBe("?");
	});
});

describe("collectCandidates", () => {
	it("orders by output budget, then provider, then id", () => {
		const fake = fakeRegistry({
			models: [
				fakeModel("beta", "small", { maxTokens: 4_096 }),
				fakeModel("alpha", "big", { maxTokens: 32_000 }),
				fakeModel("beta", "big", { maxTokens: 32_000 }),
			],
		});
		expect(collectCandidates(fake.registry).map((candidate) => candidate.ref)).toEqual([
			"alpha/big",
			"beta/big",
			"beta/small",
		]);
	});

	it("includes every registry model, including models.json entries", () => {
		const fake = fakeRegistry({ models: [fakeModel("custom-provider", "local-model")] });
		expect(collectCandidates(fake.registry).map((candidate) => candidate.ref)).toEqual([
			"custom-provider/local-model",
		]);
	});
});

describe("filterCandidates", () => {
	const candidates = collectCandidates(
		fakeRegistry({
			models: [
				fakeModel("openai", "gpt-5"),
				fakeModel("anthropic", "claude-sonnet-4"),
				fakeModel("deepseek", "deepseek-chat"),
			],
		}).registry,
	);

	it("returns everything for an empty query", () => {
		expect(filterCandidates(candidates, "   ")).toHaveLength(3);
	});

	it("matches on provider and model id subsequences", () => {
		const refs = filterCandidates(candidates, "gpt5").map((candidate) => candidate.ref);
		expect(refs).toContain("openai/gpt-5");
	});

	it("matches on the model display name", () => {
		const refs = filterCandidates(candidates, "claude").map((candidate) => candidate.ref);
		expect(refs).toContain("anthropic/claude-sonnet-4");
	});

	it("returns nothing for an unmatched query", () => {
		expect(filterCandidates(candidates, "zzzzz")).toEqual([]);
	});
});

describe("filterCandidates ranking", () => {
	it("ranks an exact provider-prefixed query above a proxy-provider id", () => {
		const candidates = collectCandidates(
			fakeRegistry({
				models: [
					fakeModel("openrouter", "openai/gpt-5", { name: "OpenAI: GPT-5" }),
					fakeModel("openai", "gpt-5", { name: "GPT-5" }),
				],
			}).registry,
		);
		const refs = filterCandidates(candidates, "openai/gpt-5").map((candidate) => candidate.ref);
		expect(refs).toContain("openai/gpt-5");
		expect(refs).toContain("openrouter/openai/gpt-5");
		expect(refs[0]).toBe("openai/gpt-5");
	});

	it("still reaches a slashed model id by its bare id", () => {
		const candidates = collectCandidates(
			fakeRegistry({ models: [fakeModel("openrouter", "openai/gpt-5", { name: "OpenAI: GPT-5" })] }).registry,
		);
		expect(filterCandidates(candidates, "gpt-5").map((candidate) => candidate.ref)).toEqual([
			"openrouter/openai/gpt-5",
		]);
	});

	it("returns the full list in default order for an empty query", () => {
		const candidates = collectCandidates(
			fakeRegistry({
				models: [
					fakeModel("beta", "small", { maxTokens: 4_096 }),
					fakeModel("alpha", "big", { maxTokens: 32_000 }),
				],
			}).registry,
		);
		expect(filterCandidates(candidates, "  ").map((candidate) => candidate.ref)).toEqual(["alpha/big", "beta/small"]);
	});

	it("is deterministic across repeated calls", () => {
		const candidates = collectCandidates(
			fakeRegistry({
				models: [fakeModel("openai", "gpt-5"), fakeModel("openrouter", "openai/gpt-5")],
			}).registry,
		);
		const first = filterCandidates(candidates, "gpt-5").map((candidate) => candidate.ref);
		const second = filterCandidates(candidates, "gpt-5").map((candidate) => candidate.ref);
		expect(second).toEqual(first);
	});
});

describe("buildSelectOptions", () => {
	it("keeps two candidates with identical labels selectable", () => {
		const first = fakeModel("provider", "model", { api: "api-one" });
		const second = fakeModel("provider", "model", { api: "api-two" });
		const candidates = collectCandidates(fakeRegistry({ models: [first, second] }).registry);
		expect(candidateLabel(candidates[0]!)).toBe(candidateLabel(candidates[1]!));

		const options = buildSelectOptions(candidates);
		expect(options).toHaveLength(2);
		expect(options[0]!.label).not.toBe(options[1]!.label);
		expect(options[0]!.candidate).toBe(candidates[0]);
		expect(options[1]!.candidate).toBe(candidates[1]);
	});
});

describe("ScaleDown route-aware display budget", () => {
	it("shows the direct-route output cap instead of the advertised value", () => {
		const model = fakeModel("scaledown", "summarize-1", {
			baseUrl: "https://api.scaledown.ai/v1",
			maxTokens: 8_192,
		});
		const [candidate] = collectCandidates(fakeRegistry({ models: [model] }).registry);
		expect(candidate?.maxTokens).toBe(4000);
		expect(candidate?.detail).toContain("out 4k");
		expect(summaryBudget(model, {})).toBe(4000);
	});

	it("keeps the gateway-advertised budget", () => {
		const model = fakeModel("openrouter", "scaledown/summarize", {
			baseUrl: "https://openrouter.ai/api/v1",
			maxTokens: 4_000,
		});
		const [candidate] = collectCandidates(fakeRegistry({ models: [model] }).registry);
		expect(candidate?.maxTokens).toBe(4_000);
		expect(summaryBudget(model, {})).toBe(4_000);
	});
});

describe("summaryBudget", () => {
	it("is capped by the model output budget", () => {
		expect(summaryBudget(fakeModel("a", "small", { maxTokens: 4_000 }), {})).toBe(4_000);
	});

	it("is capped by the configured ceiling when the model allows more", () => {
		// floor(0.8 * reserveTokens) raised to the 16000-token minimum, then capped
		// by the configured ceiling.
		expect(summaryBudget(fakeModel("a", "big", { maxTokens: 64_000 }), {})).toBe(16_000);
	});

	it("honours a lowered configured ceiling", () => {
		expect(summaryBudget(fakeModel("a", "big", { maxTokens: 64_000 }), { summaryMaxTokens: 2_048 })).toBe(2_048);
	});
});

describe("ScaleDown candidate annotation", () => {
	it("marks the direct route as streaming unsupported", () => {
		const fake = fakeRegistry({
			models: [
				fakeModel("scaledown", "summarize", { baseUrl: "https://api.scaledown.ai/v1" }),
				fakeModel("openrouter", "scaledown/summarize", { baseUrl: "https://openrouter.ai/api/v1" }),
			],
		});
		const byRef = new Map(collectCandidates(fake.registry).map((candidate) => [candidate.ref, candidate]));
		expect(byRef.get("scaledown/summarize")?.detail).toContain("streaming unsupported");
		expect(byRef.get("openrouter/scaledown/summarize")?.detail).not.toContain("streaming unsupported");
	});

	it("advertises the non-streaming transport for an adapted direct provider", () => {
		const fake = fakeRegistry({
			models: [
				fakeModel("scaledown", "summarize", { baseUrl: "https://api.scaledown.ai/v1" }),
				fakeModel("openrouter", "scaledown/summarize", { baseUrl: "https://openrouter.ai/api/v1" }),
			],
		});
		const adapted = new Set(["scaledown"]);
		const byRef = new Map(collectCandidates(fake.registry, adapted).map((candidate) => [candidate.ref, candidate]));
		expect(byRef.get("scaledown/summarize")?.detail).toContain("non-streaming transport");
		expect(byRef.get("scaledown/summarize")?.detail).not.toContain("streaming unsupported");
		expect(byRef.get("openrouter/scaledown/summarize")?.detail).not.toContain("non-streaming transport");
		// The direct-route output cap still applies.
		expect(byRef.get("scaledown/summarize")?.maxTokens).toBe(4_000);
	});
});
