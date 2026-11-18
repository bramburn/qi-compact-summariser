import { describe, expect, it } from "vitest";
import { planSummariser, resolveExtensionSelection, sameModel } from "../src/effective.ts";
import { createSummariserSession } from "../src/session.ts";
import { fakeModel, fakeRegistry } from "./helpers.ts";

const sessionModel = fakeModel("session-provider", "session-model");
const summariserModel = fakeModel("cheap-provider", "big-output");
const hostModel = fakeModel("openai", "gpt-5");

function setup() {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel, hostModel] });
	return { registry: fake.registry, session: createSummariserSession() };
}

function state(provider: string | null, modelId: string | null) {
	return { version: 1, provider, modelId, selectedAt: null };
}

describe("planSummariser", () => {
	it("abstains when the extension selection equals qi's setting", () => {
		const { registry, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		const plan = planSummariser({
			registry,
			session,
			state: state(null, null),
			hostRef: "cheap-provider/big-output",
		});

		expect(plan).toEqual({
			kind: "abstain",
			reason: "matches-host",
			hostRef: "cheap-provider/big-output",
			source: "session",
		});
	});

	it("uses the extension model and flags the override when qi's setting differs", () => {
		const { registry, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		const plan = planSummariser({
			registry,
			session,
			state: state(null, null),
			hostRef: "openai/gpt-5",
		});

		expect(plan).toMatchObject({
			kind: "use",
			model: summariserModel,
			provider: "cheap-provider",
			modelId: "big-output",
			source: "session",
			hostRef: "openai/gpt-5",
			overridesHost: true,
		});
	});

	it("uses the extension model without an override when qi has no setting", () => {
		const { registry, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		const plan = planSummariser({ registry, session, state: state(null, null) });

		expect(plan).toMatchObject({ kind: "use", overridesHost: false, hostRef: undefined });
	});

	it("abstains when neither argument selects a model", () => {
		const { registry, session } = setup();
		const plan = planSummariser({ registry, session, state: state(null, null) });
		expect(plan).toEqual({ kind: "abstain", reason: "no-selection", hostRef: undefined });
	});

	it("matches a bare host ref on model id only", () => {
		const { registry, session } = setup();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		const plan = planSummariser({ registry, session, state: state(null, null), hostRef: "big-output" });

		expect(plan).toMatchObject({ kind: "abstain", reason: "matches-host" });
	});

	it("abstains and reports qi's setting when the persisted ref cannot be resolved", () => {
		const { registry, session } = setup();
		const plan = planSummariser({
			registry,
			session,
			state: state("gone-provider", "gone-model"),
			hostRef: "openai/gpt-5",
		});

		expect(plan).toEqual({
			kind: "abstain",
			reason: "no-selection",
			hostRef: "openai/gpt-5",
		});
	});
});

describe("resolveExtensionSelection", () => {
	it("keeps the documented session > env > state precedence", () => {
		const { registry } = setup();
		const session = createSummariserSession();
		session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };

		const resolved = resolveExtensionSelection({
			registry,
			session,
			env: "openai/gpt-5",
			state: state("session-provider", "session-model"),
		});

		expect(resolved?.selection).toMatchObject({ source: "session", provider: "cheap-provider" });
	});
});

describe("sameModel", () => {
	it("is case-insensitive and provider-aware", () => {
		expect(sameModel("OpenAI/GPT-5", { provider: "openai", modelId: "gpt-5" })).toBe(true);
		expect(sameModel("openai/gpt-5", { provider: "other", modelId: "gpt-5" })).toBe(false);
		expect(sameModel("gpt-5", { provider: "other", modelId: "GPT-5" })).toBe(true);
	});
});
