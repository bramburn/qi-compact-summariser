import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ADR-0012: an observed abort terminates the host run with `{ cancel: true }`
 * instead of returning `undefined` and letting qi summarise again with an
 * already-aborted signal. Non-abort failures keep the existing fallback and
 * warning behaviour.
 */

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-abort-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-abort-cwd-"));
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

let testFallback: { provider: string; modelId: string } | undefined;
async function saveSelection(provider: string, modelId: string): Promise<void> {
	testFallback = { provider, modelId };
}
function createSummariserSession() {
	const session = createBaseSession();
	if (testFallback) session.selection = { ...testFallback };
	return session;
}

import type { CompactionResult } from "@bramburn/qi-coding-agent";
import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);
const sessionModel = fakeModel("session-provider", "session-model");
const summariserModel = fakeModel("scale-down", "summariser", { maxTokens: 64_000 });

const ABORT_MESSAGE = "Summarization failed: The operation was aborted.";
const SCALEDOWN_400 =
	'400: {"message":"Tool calls and tool messages are not supported","code":400, "metadata":{"provider_name":"ScaleDown"}}';

function setup(models = [sessionModel, summariserModel]) {
	const fake = fakeRegistry({ models });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	return { fake, context };
}

function deferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

beforeEach(async () => {
	compactMock.mockReset();
	testFallback = undefined;
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

describe("abort cancels the host run", () => {
	it("cancels at entry when the signal is already aborted, without calling compact", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const controller = new AbortController();
		controller.abort();

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result).toEqual({ cancel: true });
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
	});

	it("cancels after the adapter call rejects with a wrapped abort, silently", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const session = createSummariserSession();
		compactMock.mockRejectedValueOnce(new Error(ABORT_MESSAGE));

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(result).toEqual({ cancel: true });
		expect(context.notifications).toEqual([]);
		expect(session.capabilityBlockedRefs.size).toBe(0);
		expect(session.flight).toBeUndefined();
	});

	it("does not run the session-model fallback when the signal aborts during a transient failure", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context } = setup();
		const controller = new AbortController();
		compactMock.mockImplementationOnce(async () => {
			controller.abort();
			throw new Error("Summarization failed: error code: 504");
		});

		const result = await handleSessionBeforeCompact(
			fakeCompactEvent({ signal: controller.signal }),
			context.ctx,
			createSummariserSession(),
		);

		expect(result).toEqual({ cancel: true });
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications).toEqual([]);
	});

	it("cancels when the session-model fallback itself rejects with an abort", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		hostCompactionModel = { provider: summariserModel.provider, modelId: summariserModel.id };
		const { context } = setup();
		const session = createSummariserSession();
		session.capabilityBlockedRefs.add("scale-down/summariser");
		compactMock.mockRejectedValueOnce(new Error(ABORT_MESSAGE));

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(result).toEqual({ cancel: true });
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications).toEqual([]);
	});

	it("lets a live coalesced waiter start a fresh call when the owner aborts", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const ownerFlight = deferred<CompactionResult>();
		compactMock.mockReturnValue(ownerFlight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;
		const ownerController = new AbortController();

		const owner = handleSessionBeforeCompact(
			fakeCompactEvent({ preparation, signal: ownerController.signal }),
			context.ctx,
			session,
		);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const waiter = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		await vi.waitFor(() => expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1));

		compactMock.mockResolvedValueOnce(fakeCompactionResult("fresh"));
		ownerController.abort();

		await expect(waiter).resolves.toEqual({ compaction: fakeCompactionResult("fresh") });
		expect(compactMock).toHaveBeenCalledTimes(2);
		expect(context.notifications.filter((n) => n.type === "warning")).toEqual([]);

		ownerFlight.resolve(fakeCompactionResult("owner"));
		await expect(owner).resolves.toEqual({ cancel: true });
	});

	it("cancels a coalesced waiter whose own signal aborts", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const ownerFlight = deferred<CompactionResult>();
		compactMock.mockReturnValue(ownerFlight.promise);
		const session = createSummariserSession();
		const preparation = fakeCompactEvent().preparation;
		const waiterController = new AbortController();

		const owner = handleSessionBeforeCompact(fakeCompactEvent({ preparation }), context.ctx, session);
		await vi.waitFor(() => expect(compactMock).toHaveBeenCalledTimes(1));

		const waiter = handleSessionBeforeCompact(
			fakeCompactEvent({ preparation, signal: waiterController.signal }),
			context.ctx,
			session,
		);
		await vi.waitFor(() => expect(context.notifications.filter((n) => n.type === "info")).toHaveLength(1));

		waiterController.abort();
		await expect(waiter).resolves.toEqual({ cancel: true });
		expect(compactMock).toHaveBeenCalledTimes(1);

		ownerFlight.resolve(fakeCompactionResult());
		await owner;
	});
});

describe("abort handling does not over-suppress real failures", () => {
	it("keeps the transient warning and host fallback for a 504 with a live signal", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: error code: 504"));

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, createSummariserSession());

		expect(result).toBeUndefined();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("504");
	});

	it("keeps the capability block and host fallback for a ScaleDown 400", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		const session = createSummariserSession();
		compactMock.mockRejectedValueOnce(new Error(SCALEDOWN_400));

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(result).toBeUndefined();
		expect(session.capabilityBlockedRefs.has("scale-down/summariser")).toBe(true);
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("rejected tool messages");
	});
});
