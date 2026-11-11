import { describe, expect, it } from "vitest";
import { findModel, parseModelRef, refToString, resolveAttempt, selectionAttempts } from "../src/resolve.ts";
import { fakeModel, fakeRegistry } from "./helpers.ts";

describe("parseModelRef", () => {
	it("splits provider and model id", () => {
		expect(parseModelRef("openai/gpt-5")).toEqual({ provider: "openai", modelId: "gpt-5" });
	});

	it("keeps extra separators in the model id", () => {
		expect(parseModelRef("openrouter/anthropic/claude-sonnet-4")).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-sonnet-4",
		});
	});

	it("treats a bare value as a model id", () => {
		expect(parseModelRef("gpt-5")).toEqual({ modelId: "gpt-5" });
	});

	it("rejects blank input and a trailing separator", () => {
		expect(parseModelRef("   ")).toBeUndefined();
		expect(parseModelRef("openai/")).toEqual({ modelId: "openai/" });
	});
});

describe("selectionAttempts", () => {
	it("orders session, then env, then state", () => {
		const attempts = selectionAttempts({
			session: { provider: "session", modelId: "s1" },
			env: "env/e1",
			state: { provider: "state", modelId: "st1" },
		});
		expect(attempts.map((attempt) => attempt.source)).toEqual(["session", "env", "state"]);
	});

	it("omits missing sources", () => {
		expect(selectionAttempts({})).toEqual([]);
		expect(selectionAttempts({ env: "   " })).toEqual([]);
	});

	it("carries a bare env model id without a provider", () => {
		const attempts = selectionAttempts({ env: "bare-model" });
		expect(attempts).toHaveLength(1);
		expect(attempts[0]).toMatchObject({ source: "env", modelId: "bare-model" });
		expect(attempts[0]?.provider).toBeUndefined();
	});

	it("formats refs as provider/modelId", () => {
		expect(refToString({ provider: "a", modelId: "b" })).toBe("a/b");
	});
});

describe("resolveAttempt", () => {
	const models = [fakeModel("alpha", "big", { maxTokens: 32_000 }), fakeModel("beta", "big", { maxTokens: 16_000 })];

	it("resolves by provider and id", () => {
		const fake = fakeRegistry({ models });
		expect(
			findModel(fake.registry, { source: "state", raw: "beta/big", provider: "beta", modelId: "big" })?.provider,
		).toBe("beta");
	});

	it("resolves a bare id against the first matching provider", () => {
		const fake = fakeRegistry({ models });
		expect(findModel(fake.registry, { source: "env", raw: "big", modelId: "big" })?.provider).toBe("alpha");
	});

	it("skips attempts that do not resolve and reports the winning source", () => {
		const fake = fakeRegistry({ models });
		const resolved = resolveAttempt(
			fake.registry,
			selectionAttempts({
				session: { provider: "missing", modelId: "gone" },
				state: { provider: "beta", modelId: "big" },
			}),
		);
		expect(resolved?.selection).toEqual({ source: "state", provider: "beta", modelId: "big" });
	});

	it("returns undefined when nothing resolves", () => {
		const fake = fakeRegistry({ models });
		expect(resolveAttempt(fake.registry, selectionAttempts({ env: "nope" }))).toBeUndefined();
	});
});
