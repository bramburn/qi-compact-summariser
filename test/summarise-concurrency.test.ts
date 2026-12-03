import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-concurrency-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-concurrency-cwd-"));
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
const { createSummariserSession: createBaseSession } = await import("../src/session.ts");

/**
 * Seed a volatile fallback (ADR-0010): the state a session is in when a qi
 * settings write failed. These suites exercise the interception path, so a
 * non-adapter model must arrive as a fallback rather than as a qi setting
 * (a non-adapter qi setting is deliberately host-owned).
 */
let testFallback: { provider: string; modelId: string } | undefined;
async function saveSelection(provider: string, modelId: string): Promise<void> {
	testFallback = { provider, modelId };
}
function createSummariserSession() {
	const session = createBaseSession();
	if (testFallback) session.selection = { ...testFallback };
	return session;
}

import type { CompactionResult, SessionBeforeCompactEvent } from "@bramburn/qi-coding-agent";
import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

function setup() {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	return { fake, context };
}

function writeProjectSettings(compaction: Record<string, unknown>): void {
	mkdirSync(join(cwd, ".qi"), { recursive: true });
	writeFileSync(join(cwd, ".qi", "settings.json"), JSON.stringify({ compaction }), "utf8");
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Two events that describe clearly different work (different cut point and messages). */
function differentPreparations(): [SessionBeforeCompactEvent, SessionBeforeCompactEvent] {
	const first = fakeCompactEvent();
	const second = fakeCompactEvent({
		preparation: {
			...(first.preparation as unknown as Record<string, unknown>),
			firstKeptEntryId: "entry-5",
			tokensBefore: 140_000,
			messagesToSummarize: [
				{ role: "user", content: "different", timestamp: 9_000 },
				{ role: "assistant", content: "different", timestamp: 9_001 },
			],
		} as unknown as SessionBeforeCompactEvent["preparation"],
	});
	return [first, second];
}

beforeEach(async () => {
	compactMock.mockReset();
	testFallback = undefined;
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
	writeProjectSettings({});
});

describe("single-flight compaction", () => {
	it("coalesces two concurrent invocations for the same preparation", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const flight = deferred<CompactionResult>();
		compactMock.mockReturnValue(flight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;

		const first = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		const second = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);

		// Wait until the duplicate has entered the coalescing branch before the
		// flight settles, otherwise the race is not exercised deterministically.
		await vi.waitFor(() => expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1));
		expect(compactMock).toHaveBeenCalledTimes(1);
		flight.resolve(fakeCompactionResult("shared"));

		const [a, b] = await Promise.all([first, second]);
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(a).toEqual({ compaction: fakeCompactionResult("shared") });
		expect(a?.compaction).toBe(b?.compaction);

		const infos = context.notifications.filter((n) => n.type === "info");
		expect(infos).toHaveLength(1);
		expect(infos[0]?.message).toContain("already in progress");
		expect(session.flight).toBeUndefined();
	});

	it("notifies once for a burst of three duplicates", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const flight = deferred<CompactionResult>();
		compactMock.mockReturnValue(flight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;

		const calls = [
			handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session),
			handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session),
			handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session),
		];

		await vi.waitFor(() => expect(context.notifications).toHaveLength(1));
		flight.resolve(fakeCompactionResult());
		await Promise.all(calls);

		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1);
	});

	it("serialises different preparations instead of running them in parallel", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const firstFlight = deferred<CompactionResult>();
		compactMock.mockReturnValueOnce(firstFlight.promise);
		compactMock.mockResolvedValueOnce(fakeCompactionResult("second"));
		const session = createSummariserSession();
		const [firstEvent, secondEvent] = differentPreparations();

		const first = handleSessionBeforeCompact(firstEvent, context.ctx, session);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const second = handleSessionBeforeCompact(secondEvent, context.ctx, session);
		// Give the second invocation ample time to reach the guard. Without
		// serialisation it would start its own compact() call here.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(compactMock).toHaveBeenCalledTimes(1);

		firstFlight.resolve(fakeCompactionResult("first"));
		const [a, b] = await Promise.all([first, second]);

		expect(compactMock).toHaveBeenCalledTimes(2);
		expect(a?.compaction?.summary).toBe("first");
		expect(b?.compaction?.summary).toBe("second");
	});

	it("clears the flight after a transient failure so the next invocation starts fresh", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const flight = deferred<CompactionResult>();
		compactMock.mockReturnValueOnce(flight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;

		const owner = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		const duplicate = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		await vi.waitFor(() => expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1));
		expect(compactMock).toHaveBeenCalledTimes(1);

		flight.reject(new Error("Summarization failed: error code: 504"));
		const [a, b] = await Promise.all([owner, duplicate]);

		expect(a).toBeUndefined();
		expect(b).toBeUndefined();
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(session.flight).toBeUndefined();

		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("504");
		expect(warnings[0]?.message).toContain("built-in");

		compactMock.mockResolvedValueOnce(fakeCompactionResult("retry-free"));
		const next = await handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		expect(next?.compaction?.summary).toBe("retry-free");
		expect(compactMock).toHaveBeenCalledTimes(2);
	});

	it("returns silently for a duplicate whose signal is already aborted", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const flight = deferred<CompactionResult>();
		compactMock.mockReturnValue(flight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;

		const owner = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const controller = new AbortController();
		controller.abort();
		const duplicate = await handleSessionBeforeCompact(
			fakeCompactEvent({ preparation, signal: controller.signal }),
			context.ctx,
			session,
		);

		expect(duplicate).toBeUndefined();
		expect(context.notifications).toEqual([]);
		expect(compactMock).toHaveBeenCalledTimes(1);

		flight.resolve(fakeCompactionResult());
		await owner;
	});

	it("does not engage the guard when there is no selection", async () => {
		const { context } = setup();
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;

		const results = await Promise.all([
			handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session),
			handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session),
		]);

		expect(results).toEqual([undefined, undefined]);
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
		expect(session.flight).toBeUndefined();
	});

	it("releases a coalesced waiter when the owner aborts, then starts a fresh flight (R1)", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const ownerFlight = deferred<CompactionResult>();
		compactMock.mockReturnValue(ownerFlight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;
		const controller = new AbortController();

		const owner = handleSessionBeforeCompact(
			fakeCompactEvent({ preparation, signal: controller.signal }),
			context.ctx,
			session,
		);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const waiter = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		await vi.waitFor(() => expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1));

		// The host aborts the owner's compaction, but the owner's promise never
		// settles (the host ignored its own signal). The waiter must not hang.
		controller.abort();
		await expect(waiter).resolves.toBeUndefined();
		expect(context.notifications.filter((n) => n.type === "warning")).toEqual([]);

		// The dead flight must not poison the next /compact: a fresh host call runs.
		compactMock.mockResolvedValueOnce(fakeCompactionResult("fresh"));
		const fresh = await handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		expect(fresh?.compaction?.summary).toBe("fresh");
		expect(compactMock).toHaveBeenCalledTimes(2);

		// The dead owner settling later must not clobber the newer state.
		ownerFlight.resolve(fakeCompactionResult("owner"));
		await owner;
	});

	it("never leaves a flight behind when pre-call code throws (R2)", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const session = createSummariserSession();
		vi.spyOn(context.ctx.modelRegistry, "getApiKeyAndHeaders").mockRejectedValueOnce(new Error("boom"));

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(session.flight).toBeUndefined();
		expect(context.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});

	it("serialises identical entry lists whose kinds differ (R3)", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const firstFlight = deferred<CompactionResult>();
		compactMock.mockReturnValueOnce(firstFlight.promise);
		compactMock.mockResolvedValueOnce(fakeCompactionResult("full"));
		const session = createSummariserSession();
		const base = fakeCompactEvent().preparation as unknown as Record<string, unknown>;

		const prefixEvent = fakeCompactEvent({
			preparation: { ...base, mode: "turn-prefix" } as unknown as SessionBeforeCompactEvent["preparation"],
		});
		const fullEvent = fakeCompactEvent({
			preparation: { ...base, mode: "full" } as unknown as SessionBeforeCompactEvent["preparation"],
		});

		const first = handleSessionBeforeCompact(prefixEvent, context.ctx, session);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const second = handleSessionBeforeCompact(fullEvent, context.ctx, session);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(0);

		firstFlight.resolve(fakeCompactionResult("prefix"));
		const [a, b] = await Promise.all([first, second]);
		expect(a?.compaction?.summary).toBe("prefix");
		expect(b?.compaction?.summary).toBe("full");
		expect(compactMock).toHaveBeenCalledTimes(2);
	});

	it('serialises "default"-key flights instead of coalescing (R4)', async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const firstFlight = deferred<CompactionResult>();
		compactMock.mockReturnValueOnce(firstFlight.promise);
		compactMock.mockResolvedValueOnce(fakeCompactionResult("second"));
		const session = createSummariserSession();

		// No messagesToSummarize -> flightKey falls back to "default".
		const opaque = { firstKeptEntryId: "entry-1" } as unknown as SessionBeforeCompactEvent["preparation"];

		const first = handleSessionBeforeCompact(fakeCompactEvent({ preparation: opaque }), context.ctx, session);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const second = handleSessionBeforeCompact(fakeCompactEvent({ preparation: opaque }), context.ctx, session);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(0);

		firstFlight.resolve(fakeCompactionResult("first"));
		const [, b] = await Promise.all([first, second]);
		expect(b?.compaction?.summary).toBe("second");
		expect(compactMock).toHaveBeenCalledTimes(2);
	});

	it("abstains before the guard for a non-adapter qi setting", async () => {
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context } = setup();
		const session = createSummariserSession();

		const [a, b] = await Promise.all([
			handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session),
			handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session),
		]);

		expect(a).toBeUndefined();
		expect(b).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
		expect(session.flight).toBeUndefined();
	});
});
