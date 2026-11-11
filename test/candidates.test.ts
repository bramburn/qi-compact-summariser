import { describe, expect, it } from "vitest";
import { collectCandidates, filterCandidates, formatTokens, summaryBudget } from "../src/candidates.ts";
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
