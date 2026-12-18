/**
 * Supersede-safe background compaction (R-SUMMODEL-038, ADR-0014).
 *
 * The host discards any in-flight background summarisation when a newer
 * compaction request arrives (`compactInBackground()` / `compact()` both call
 * `_abortBackgroundCompaction()`, and the host's own threshold and overflow
 * auto-compaction do the same). These tests pin the extension's response: stay
 * inert while our own work is in flight, cool down after a supersede, announce
 * a supersede once at info severity, and never treat it as a failure.
 */

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-supersede-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-supersede-cwd-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
	SettingsManager: {
		create: () => ({
			getCompactionModel: () => undefined,
			setCompactionModel: () => {},
			flush: async () => {},
			drainErrors: () => [],
		}),
	},
}));

import type { CompactionResult, SessionBeforeCompactEvent } from "@bramburn/qi-coding-agent";
import type { ProactiveDeps } from "../src/proactive.ts";
import type { SummariserSession } from "../src/session.ts";

const { compact } = await import("@bramburn/qi-coding-agent");
const { clearSelection } = await import("../src/config.ts");
const { handleProactiveCompactError, handleTurnEnd, inSupersedeCooldown, SUPERSEDE_COOLDOWN_MS } = await import(
	"../src/proactive.ts"
);
const { handleSessionBeforeCompact, SUPERSEDE_NOTICE } = await import("../src/summarise.ts");
const { createSummariserSession } = await import("../src/session.ts");
const { flightKey, flightKind } = await import("../src/inflight.ts");

import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

function deps(overrides: Partial<ProactiveDeps> = {}): ProactiveDeps {
	return {
		readHostCompactionModel: () => undefined,
		env: {},
		...overrides,
	};
}

interface ProactiveHarness {
	session: SummariserSession;
	ctx: ReturnType<typeof fakeContext>["ctx"];
	notifications: ReturnType<typeof fakeContext>["notifications"];
	compact: ReturnType<typeof vi.fn>;
}

function proactiveHarness(): ProactiveHarness {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	const compactSpy = vi.fn();
	const ctx = context.ctx as unknown as Record<string, unknown>;
	ctx.compact = compactSpy;
	ctx.getContextUsage = () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 });
	const session = createSummariserSession();
	session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };
	return { session, ctx: context.ctx, notifications: context.notifications, compact: compactSpy };
}

function hookContext() {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	const session = createSummariserSession();
	session.selection = { provider: summariserModel.provider, modelId: summariserModel.id };
	return { context, session };
}

/** A flight that never settles by itself, as the host can leave one behind. */
function hungFlight(
	preparation: SessionBeforeCompactEvent["preparation"],
	ownerSignal: AbortSignal,
): NonNullable<SummariserSession["flight"]> {
	return {
		key: flightKey(preparation),
		kind: flightKind(preparation),
		startedAt: Date.now(),
		notifiedDuplicate: false,
		ownerSignal,
		promise: new Promise<CompactionResult | undefined>(() => {}),
	};
}

function supersedeNoticeCount(notifications: { message: string; type?: string }[]): number {
	return notifications.filter((n) => n.type === "info" && n.message === SUPERSEDE_NOTICE).length;
}

beforeEach(async () => {
	compactMock.mockReset();
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
	delete process.env.QI_COMPACT_THRESHOLD;
});

describe("proactive trigger is supersede-aware", () => {
	it("is inert while an extension flight is live", async () => {
		const h = proactiveHarness();
		h.session.flight = hungFlight(fakeCompactEvent().preparation, new AbortController().signal);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.notifications).toEqual([]);
	});

	it("is inert while a proactive request has not reached a flight", async () => {
		const h = proactiveHarness();
		h.session.proactiveWait = { promise: Promise.resolve(), resolve: () => {} };
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.notifications).toEqual([]);
	});

	it("is inert inside the supersede cooldown and fires again once it elapses", async () => {
		const h = proactiveHarness();

		h.session.lastSupersedeAt = Date.now();
		expect(inSupersedeCooldown(h.session)).toBe(true);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.notifications).toEqual([]);

		// One millisecond past the window: the trigger is allowed again.
		h.session.lastSupersedeAt = Date.now() - SUPERSEDE_COOLDOWN_MS - 1;
		expect(inSupersedeCooldown(h.session)).toBe(false);
		await handleTurnEnd(h.ctx, h.session, deps());
		expect(h.compact).toHaveBeenCalledTimes(1);
		expect(h.compact.mock.calls[0]?.[0]).toMatchObject({ background: true });
		expect(h.notifications).toHaveLength(1);
	});
});

describe("supersede handling in the compaction hook", () => {
	it("records a supersede, notifies once per burst, and re-issues one call per supersede", async () => {
		const { context, session } = hookContext();
		compactMock.mockResolvedValue(fakeCompactionResult("replacement"));

		async function supersedeOnce(): Promise<void> {
			const owner = new AbortController();
			const event = fakeCompactEvent();
			session.flight = hungFlight(event.preparation, owner.signal);
			compactMock.mockClear();

			const waiter = handleSessionBeforeCompact(event, context.ctx, session);
			// Let the waiter reach the coalescing branch, then have the host
			// discard the owner — the supersede the extension must survive.
			await vi.waitFor(() => expect(session.flight).toBeDefined());
			await new Promise((resolve) => setTimeout(resolve, 10));
			owner.abort();
			await waiter;

			// Exactly one fresh host call for the replacement summary.
			expect(compactMock).toHaveBeenCalledTimes(1);
		}

		await supersedeOnce();
		expect(session.lastSupersedeAt).toBeDefined();
		expect(supersedeNoticeCount(context.notifications)).toBe(1);

		const firstSupersedeAt = session.lastSupersedeAt;
		await supersedeOnce();
		// A second supersede inside the cooldown window re-arms the cooldown but
		// must not repeat the notice: one burst, one line.
		expect(session.lastSupersedeAt).toBeGreaterThanOrEqual(firstSupersedeAt ?? 0);
		expect(supersedeNoticeCount(context.notifications)).toBe(1);
		expect(context.notifications.filter((n) => n.type === "error")).toEqual([]);
	});

	it("stays completely silent when the waiter's own signal aborts", async () => {
		const { context, session } = hookContext();
		const owner = new AbortController();
		const waiterSignal = new AbortController();
		const event = fakeCompactEvent({ signal: waiterSignal.signal });
		session.flight = hungFlight(event.preparation, owner.signal);

		const waiter = handleSessionBeforeCompact(event, context.ctx, session);
		await new Promise((resolve) => setTimeout(resolve, 10));
		// The user aborted: this is a cancellation, never a supersede.
		waiterSignal.abort();
		const result = await waiter;

		expect(result).toEqual({ cancel: true });
		expect(session.lastSupersedeAt).toBeUndefined();
		expect(supersedeNoticeCount(context.notifications)).toBe(0);
		// The only line is the ordinary coalesce notice, not a supersede or a failure.
		expect(context.notifications.filter((n) => n.type === "error")).toEqual([]);
		expect(compactMock).not.toHaveBeenCalled();
	});
});

describe("handleProactiveCompactError supersede cooldown", () => {
	it("starts the cooldown when an abort-shaped error lands while our flight is live", async () => {
		const h = proactiveHarness();
		h.session.flight = hungFlight(fakeCompactEvent().preparation, new AbortController().signal);
		h.session.proactiveWait = { promise: Promise.resolve(), resolve: () => {} };

		handleProactiveCompactError(h.session, new Error("Operation aborted"));

		expect(h.session.lastSupersedeAt).toBeDefined();
		expect(h.session.proactiveWait).toBeUndefined();
		expect(h.notifications).toEqual([]);
	});

	it("does not start the cooldown for a host skip with no flight of ours", () => {
		const h = proactiveHarness();
		h.session.proactiveWait = { promise: Promise.resolve(), resolve: () => {} };

		handleProactiveCompactError(h.session, new Error("Nothing to compact"));

		expect(h.session.lastSupersedeAt).toBeUndefined();
		expect(h.session.proactiveWait).toBeUndefined();
		expect(h.notifications).toEqual([]);
	});
});

describe("blocking compaction is never used", () => {
	it("passes background: true at every ctx.compact call site (ADR-0014 AC7)", () => {
		// Blocking compact() aborts the live turn by host design; the extension must
		// only ever request the non-destructive background path.
		const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
		const files: string[] = [];
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.name.endsWith(".ts")) files.push(full);
			}
		};
		walk(srcRoot);

		const callSites = files.flatMap((file) =>
			[...readFileSync(file, "utf8").matchAll(/ctx\.compact\(\s*\{([\s\S]{0,400}?)\}\s*\)/g)].map((match) => ({
				file,
				options: match[1] ?? "",
			})),
		);
		expect(callSites.length).toBeGreaterThan(0);
		for (const site of callSites) {
			expect(site.options, `${site.file} calls ctx.compact without background: true`).toMatch(/background:\s*true/);
		}
	});
});
