import { describe, expect, it } from "vitest";
import { planSummariser, resolveEnvSelection, sameModel } from "../src/effective.ts";
import { createSummariserSession } from "../src/session.ts";
import { fakeModel, fakeRegistry } from "./helpers.ts";

const sessionModel = fakeModel("session-provider", "session-model");
const summariserModel = fakeModel("cheap-provider", "big-output");
const hostModel = fakeModel("openai", "gpt-5");
const scaleDown = fakeModel("openrouter", "scaledown/summarize", { maxTokens: 4_000 });

const registry = fakeRegistry({ models: [sessionModel, summariserModel, hostModel, scaleDown] }).registry;

function session(fallback?: { provider: string; modelId: string }) {
	const value = createSummariserSession();
	if (fallback) value.selection = fallback;
	return value;
}

describe("planSummariser precedence (R-SUMMODEL-033)", () => {
	it("abstains when nothing is set", () => {
		expect(planSummariser({ registry, session: session() })).toEqual({
			kind: "abstain",
			reason: "host-owned",
			hostRef: undefined,
		});
	});

	it("abstains for a non-adapter qi setting", () => {
		expect(planSummariser({ registry, session: session(), hostRef: "openai/gpt-5" })).toEqual({
			kind: "abstain",
			reason: "host-owned",
			hostRef: "openai/gpt-5",
		});
	});

	it("abstains for an unresolvable qi setting", () => {
		expect(planSummariser({ registry, session: session(), hostRef: "gone/provider" })).toEqual({
			kind: "abstain",
			reason: "host-owned",
			hostRef: "gone/provider",
		});
	});

	it("intercepts a ScaleDown qi setting via the adapter exception", () => {
		const plan = planSummariser({ registry, session: session(), hostRef: "openrouter/scaledown/summarize" });
		expect(plan).toMatchObject({
			kind: "use",
			model: scaleDown,
			provider: "openrouter",
			modelId: "scaledown/summarize",
			source: "host-setting-adapter",
			hostRef: "openrouter/scaledown/summarize",
			overridesHost: false,
		});
	});

	it("resolves a bare ScaleDown host ref by model id", () => {
		const direct = fakeModel("scaledown", "summarize");
		const local = fakeRegistry({ models: [direct] }).registry;
		const plan = planSummariser({ registry: local, session: session(), hostRef: "summarize" });
		expect(plan).toMatchObject({ kind: "use", source: "host-setting-adapter", model: direct });
	});

	it("uses the env override and flags that it overrides a different qi setting", () => {
		const plan = planSummariser({
			registry,
			session: session(),
			env: "cheap-provider/big-output",
			hostRef: "openai/gpt-5",
		});
		expect(plan).toMatchObject({
			kind: "use",
			model: summariserModel,
			source: "env",
			hostRef: "openai/gpt-5",
			overridesHost: true,
		});
	});

	it("does not flag an override when env matches qi's setting", () => {
		const plan = planSummariser({
			registry,
			session: session(),
			env: "cheap-provider/big-output",
			hostRef: "cheap-provider/big-output",
		});
		expect(plan).toMatchObject({ kind: "use", source: "env", overridesHost: false });
	});

	it("falls through an unresolvable env override to the adapter exception", () => {
		const plan = planSummariser({
			registry,
			session: session(),
			env: "gone/missing",
			hostRef: "openrouter/scaledown/summarize",
		});
		expect(plan).toMatchObject({ kind: "use", source: "host-setting-adapter" });
	});

	it("falls through an unresolvable env override to host-owned abstention", () => {
		const plan = planSummariser({ registry, session: session(), env: "gone/missing", hostRef: "openai/gpt-5" });
		expect(plan).toEqual({ kind: "abstain", reason: "host-owned", hostRef: "openai/gpt-5" });
	});

	it("gives a volatile fallback precedence over env and qi", () => {
		const plan = planSummariser({
			registry,
			session: session({ provider: "cheap-provider", modelId: "big-output" }),
			env: "openai/gpt-5",
			hostRef: "openrouter/scaledown/summarize",
		});
		expect(plan).toMatchObject({
			kind: "use",
			model: summariserModel,
			source: "fallback",
			overridesHost: true,
		});
	});

	it("ignores an unresolvable volatile fallback", () => {
		const plan = planSummariser({
			registry,
			session: session({ provider: "gone", modelId: "missing" }),
			hostRef: "openrouter/scaledown/summarize",
		});
		expect(plan).toMatchObject({ kind: "use", source: "host-setting-adapter" });
	});
});

describe("resolveEnvSelection", () => {
	it("resolves provider-qualified and bare refs", () => {
		expect(resolveEnvSelection(registry, "cheap-provider/big-output")?.model.id).toBe("big-output");
		expect(resolveEnvSelection(registry, "big-output")?.model.id).toBe("big-output");
	});

	it("returns undefined for empty or unresolvable values", () => {
		expect(resolveEnvSelection(registry, "   ")).toBeUndefined();
		expect(resolveEnvSelection(registry, "gone/missing")).toBeUndefined();
	});
});

describe("sameModel", () => {
	it("matches a bare host ref on model id only", () => {
		expect(sameModel("big-output", { provider: "cheap-provider", modelId: "big-output" })).toBe(true);
	});

	it("requires the provider for a qualified ref", () => {
		expect(sameModel("other-provider/big-output", { provider: "cheap-provider", modelId: "big-output" })).toBe(false);
		expect(sameModel("other-provider/big-output", { modelId: "big-output" })).toBe(true);
		expect(sameModel("cheap-provider/big-output", { provider: "cheap-provider", modelId: "big-output" })).toBe(true);
	});

	it("is case-insensitive", () => {
		expect(sameModel("CHEAP-PROVIDER/BIG-OUTPUT", { provider: "cheap-provider", modelId: "big-output" })).toBe(true);
	});
});
