import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_THRESHOLD,
	handleProactiveCompactError,
	handleTurnEnd,
	handleTurnStart,
	type ProactiveDeps,
	ratioFromUsage,
	resolveThreshold,
	settleProactive,
	usageRatio,
} from "../src/proactive.ts";
import { createSummariserSession, type SummariserSession } from "../src/session.ts";
import { fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-proactive-"));

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

function deps(overrides: Partial<ProactiveDeps> = {}): ProactiveDeps {
	return {
		readHostCompactionModel: () => undefined,
		env: {},
		...overrides,
	};
}

interface Harness {
	session: SummariserSession;
	ctx: ReturnType<typeof fakeContext>["ctx"];
	notifications: ReturnType<typeof fakeContext>["notifications"];
	compact: ReturnType<typeof vi.fn>;
	setUsage: (percent: number | null) => void;
}

function harness(selected = true): Harness {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	const compact = vi.fn();
	let percent: number | null = 80;
	const ctx = context.ctx as unknown as Record<string, unknown>;
	ctx.compact = compact;
	ctx.getContextUsage = () => ({
		tokens: percent === null ? null : percent * 1_000,
		contextWindow: 100_000,
		percent,
	});
	const session = createSummariserSession();
	if (selected) session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };
	return {
		session,
		ctx: context.ctx,
		notifications: context.notifications,
		compact,
		setUsage: (value) => {
			percent = value;
		},
	};
}

beforeEach(() => {
	delete process.env.QI_COMPACT_THRESHOLD;
});

describe("resolveThreshold", () => {
	it("defaults to 0.75", () => {
		expect(resolveThreshold({})).toBe(DEFAULT_THRESHOLD);
	});

	it("honours QI_COMPACT_THRESHOLD over the persisted value", () => {
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: "0.6" }, 0.8)).toBe(0.6);
		expect(resolveThreshold({}, 0.8)).toBe(0.8);
	});

	it("clamps finite values into [0.5, 0.95]", () => {
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: "0.1" })).toBe(0.5);
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: "1.5" })).toBe(0.95);
	});

	it("falls back to the default for non-numeric input", () => {
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: "soon" })).toBe(DEFAULT_THRESHOLD);
	});

	it("returns off for 'off' in any case", () => {
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: "off" })).toBe("off");
		expect(resolveThreshold({ QI_COMPACT_THRESHOLD: " OFF " })).toBe("off");
	});
});

describe("usage ratio", () => {
	it("computes a ratio only from usable counts", () => {
		expect(usageRatio(75_000, 100_000)).toBe(0.75);
		expect(usageRatio(0, 100_000)).toBeUndefined();
		expect(usageRatio(75_000, 0)).toBeUndefined();
		expect(usageRatio(undefined, 100_000)).toBeUndefined();
	});

	it("prefers the host's reported percent", () => {
		expect(ratioFromUsage({ tokens: 10, contextWindow: 100_000, percent: 80 })).toBe(0.8);
		expect(ratioFromUsage({ tokens: 75_000, contextWindow: 100_000, percent: null })).toBe(0.75);
	});
});

describe("handleTurnEnd", () => {
	it("is inert without a selection", async () => {
		const h = harness(false);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.notifications).toEqual([]);
		expect(h.session.proactiveNotifiedAt).toBeUndefined();
	});

	it("is inert for a non-adapter qi compaction model", async () => {
		const h = harness(false);
		await handleTurnEnd(
			h.ctx,
			h.session,
			deps({ readHostCompactionModel: () => `${summariserModel.provider}/${summariserModel.id}` }),
		);
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.notifications).toEqual([]);
	});

	it("is inert when QI_COMPACT_THRESHOLD=off", async () => {
		const h = harness();
		await handleTurnEnd(h.ctx, h.session, deps({ env: { QI_COMPACT_THRESHOLD: "off" } }));
		expect(h.compact).not.toHaveBeenCalled();
	});

	it("is inert for the unsupported ScaleDown direct route", async () => {
		const direct = fakeModel("scaledown", "summarize-1", { baseUrl: "https://api.scaledown.ai/v1" });
		const fake = fakeRegistry({ models: [sessionModel, direct] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const compact = vi.fn();
		const ctx = context.ctx as unknown as Record<string, unknown>;
		ctx.compact = compact;
		ctx.getContextUsage = () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
		const session = createSummariserSession();
		session.selection = { provider: direct.provider, modelId: direct.id };
		await handleTurnEnd(context.ctx, session, deps());
		expect(compact).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
		expect(session.proactiveNotifiedAt).toBeUndefined();
	});

	it("is active for an adapted ScaleDown direct route", async () => {
		const direct = fakeModel("scaledown", "summarize-1", { baseUrl: "https://api.scaledown.ai/v1" });
		const fake = fakeRegistry({ models: [sessionModel, direct] });
		const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const compact = vi.fn();
		const ctx = context.ctx as unknown as Record<string, unknown>;
		ctx.compact = compact;
		ctx.getContextUsage = () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
		const session = createSummariserSession();
		session.selection = { provider: direct.provider, modelId: direct.id };
		session.scaledownTransportProviders.add("scaledown");
		await handleTurnEnd(context.ctx, session, deps());
		expect(compact).toHaveBeenCalledTimes(1);
		expect(context.notifications[0]?.message).toContain("scaledown/summarize-1");
	});

	it("is inert for a capability-blocked ref", async () => {
		const h = harness();
		h.session.capabilityBlockedRefs.add("cheap-provider/big-output");
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
	});

	it("is inert below the threshold", async () => {
		const h = harness();
		h.setUsage(70);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
	});

	it("requests one background compaction and notifies at the threshold", async () => {
		const h = harness();
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).toHaveBeenCalledTimes(1);
		expect(h.compact.mock.calls[0]?.[0]).toMatchObject({ background: true });
		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0]?.message).toContain("80%");
		expect(h.notifications[0]?.message).toContain("cheap-provider/big-output");
		expect(h.session.proactiveWait).toBeDefined();
	});

	it("notifies once per 5-point band", async () => {
		const h = harness();
		await handleTurnEnd(h.ctx, h.session, deps());
		settleProactive(h.session);

		// Same usage: no second notice.
		h.setUsage(82);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).toHaveBeenCalledTimes(1);

		// Another 5 points: fires again.
		h.setUsage(86);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).toHaveBeenCalledTimes(2);
		expect(h.notifications).toHaveLength(2);
	});
});

describe("handleProactiveCompactError", () => {
	function pendingSession() {
		const session = createSummariserSession();
		session.proactiveWait = { promise: Promise.resolve(), resolve: () => {} };
		return session;
	}

	it.each([
		new DOMException("This operation was aborted", "AbortError"),
		new Error("Summarization failed: The operation was aborted."),
		new Error("Compaction cancelled"),
		new Error("Nothing to compact"),
		new Error("Already compacted"),
		new Error("nothing to summarize"),
		new Error("no valid cut point"),
	])("settles silently for %s", (error) => {
		const session = pendingSession();
		handleProactiveCompactError(session, error);
		expect(session.proactiveWait).toBeUndefined();
	});

	it("settles a genuine failure without throwing or notifying", () => {
		const session = pendingSession();
		handleProactiveCompactError(session, new Error("error code: 504"));
		expect(session.proactiveWait).toBeUndefined();
	});
});

describe("handleTurnStart gate", () => {
	function flightOf(promise: Promise<undefined>, ownerSignal?: AbortSignal) {
		return { key: "k", startedAt: 0, notifiedDuplicate: false, promise, ownerSignal };
	}

	it("returns immediately when nothing is in flight", async () => {
		const h = harness();
		await expect(handleTurnStart(h.ctx, h.session)).resolves.toBeUndefined();
	});

	it("waits for the active flight to settle", async () => {
		const h = harness();
		let resolve!: (value: undefined) => void;
		h.session.flight = flightOf(
			new Promise<undefined>((r) => {
				resolve = r;
			}),
		);
		let released = false;
		const gate = handleTurnStart(h.ctx, h.session).then(() => {
			released = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(released).toBe(false);
		resolve(undefined);
		await gate;
		expect(released).toBe(true);
	});

	it("releases when the flight owner aborts", async () => {
		const h = harness();
		const controller = new AbortController();
		h.session.flight = flightOf(new Promise<undefined>(() => {}), controller.signal);
		const gate = handleTurnStart(h.ctx, h.session);
		controller.abort();
		await expect(gate).resolves.toBeUndefined();
		// An aborted flight must not stay populated and poison later compactions.
		expect(h.session.flight).toBeUndefined();
	});

	it("waits for a pending proactive request to reach the flight", async () => {
		const h = harness();
		let resolveReady!: () => void;
		h.session.proactiveWait = {
			promise: new Promise<void>((r) => {
				resolveReady = r;
			}),
			resolve: () => {},
		};
		let released = false;
		const gate = handleTurnStart(h.ctx, h.session).then(() => {
			released = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(released).toBe(false);
		resolveReady();
		await gate;
		expect(released).toBe(true);
	});
});
