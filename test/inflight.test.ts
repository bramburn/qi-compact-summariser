import type { CompactionResult } from "@bramburn/qi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	awaitFlight,
	awaitFlightOutcome,
	dropDeadFlight,
	flightKey,
	flightKind,
	isTransientProviderError,
} from "../src/inflight.ts";

function preparation(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		firstKeptEntryId: "entry-2",
		messagesToSummarize: [
			{ role: "user", content: "a", timestamp: 1000 },
			{ role: "assistant", content: "b", timestamp: 1001 },
		],
		turnPrefixMessages: [],
		previousSummary: undefined,
		isSplitTurn: false,
		tokensBefore: 100_000,
		...overrides,
	};
}

describe("flightKey", () => {
	it("is stable for the same preparation", () => {
		expect(flightKey(preparation())).toBe(flightKey(preparation()));
	});

	it("changes when the messages to summarise change", () => {
		const longer = preparation({
			messagesToSummarize: [
				{ role: "user", content: "a", timestamp: 900 },
				{ role: "user", content: "a", timestamp: 1000 },
				{ role: "assistant", content: "b", timestamp: 1001 },
			],
		});
		expect(flightKey(preparation())).not.toBe(flightKey(longer));
	});

	it("changes when the cut point changes", () => {
		expect(flightKey(preparation())).not.toBe(flightKey(preparation({ firstKeptEntryId: "entry-3" })));
	});

	it("changes when the split-turn flag changes", () => {
		expect(flightKey(preparation())).not.toBe(flightKey(preparation({ isSplitTurn: true })));
	});

	it("falls back to a constant key for unknown shapes without throwing", () => {
		expect(flightKey(undefined)).toBe("default");
		expect(flightKey(null)).toBe("default");
		expect(flightKey("garbage")).toBe("default");
		expect(flightKey({ firstKeptEntryId: "entry-1" })).toBe("default");
	});
});

describe("isTransientProviderError", () => {
	it.each([
		["error code: 504", true],
		["502 Bad Gateway", true],
		["503 Service Unavailable", true],
		["request timed out", true],
		["timeout after 30s", true],
		["read ETIMEDOUT", true],
		["read ECONNRESET", true],
		["socket hang up", true],
		["fetch failed", true],
		["invalid api key (401)", false],
		["400 Bad Request", false],
		["generation hit the token cap and the summary is incomplete", false],
	])("%s => %s", (message, expected) => {
		expect(isTransientProviderError(new Error(message))).toBe(expected);
	});

	it("accepts non-Error values", () => {
		expect(isTransientProviderError("error code: 504")).toBe(true);
		expect(isTransientProviderError(42)).toBe(false);
	});
});

describe("flightKind", () => {
	it("derives kind from split-turn preparations", () => {
		expect(flightKind(preparation({ isSplitTurn: true, turnPrefixMessages: [{ role: "user" }] }))).toBe(
			"turn-prefix",
		);
		expect(flightKind(preparation())).toBe("full");
	});

	it("honours explicit mode and isPrefix discriminators", () => {
		expect(flightKind(preparation({ mode: "turn-prefix" }))).toBe("turn-prefix");
		expect(flightKind(preparation({ isPrefix: true }))).toBe("turn-prefix");
		expect(flightKind(preparation({ isPrefix: false }))).toBe("full");
	});

	it("returns unknown for opaque preparations", () => {
		expect(flightKind(undefined)).toBe("unknown");
		expect(flightKind("garbage")).toBe("unknown");
	});
});

describe("awaitFlight", () => {
	const result = (summary: string) => ({ summary, firstKeptEntryId: "e", tokensBefore: 1 }) as CompactionResult;

	function flightOf(promise: Promise<CompactionResult | undefined>, ownerSignal?: AbortSignal) {
		return { key: "k", startedAt: 0, notifiedDuplicate: false, ownerSignal, promise };
	}

	it("resolves the flight result when it settles", async () => {
		const flight = flightOf(Promise.resolve(result("done")));
		await expect(awaitFlight(flight)).resolves.toEqual(result("done"));
	});

	it("resolves undefined as soon as the owner aborts", async () => {
		const controller = new AbortController();
		const flight = flightOf(new Promise<CompactionResult | undefined>(() => {}), controller.signal);
		const waiting = awaitFlight(flight);
		controller.abort();
		await expect(waiting).resolves.toBeUndefined();
	});

	it("resolves undefined when the waiter aborts", async () => {
		const controller = new AbortController();
		const flight = flightOf(new Promise<CompactionResult | undefined>(() => {}));
		const waiting = awaitFlight(flight, controller.signal);
		controller.abort();
		await expect(waiting).resolves.toBeUndefined();
	});

	it("resolves undefined on a rejected flight", async () => {
		const flight = flightOf(Promise.reject(new Error("nope")) as Promise<CompactionResult | undefined>);
		await expect(awaitFlight(flight)).resolves.toBeUndefined();
	});
});

describe("awaitFlightOutcome", () => {
	const result = (summary: string) => ({ summary, firstKeptEntryId: "e", tokensBefore: 1 }) as CompactionResult;

	function flightOf(promise: Promise<CompactionResult | undefined>, ownerSignal?: AbortSignal) {
		return { key: "k", startedAt: 0, notifiedDuplicate: false, ownerSignal, promise };
	}

	it("reports a resolved flight with its result", async () => {
		const flight = flightOf(Promise.resolve(result("done")));
		await expect(awaitFlightOutcome(flight)).resolves.toEqual({ status: "resolved", result: result("done") });
	});

	it("reports a resolved flight with no result", async () => {
		const flight = flightOf(Promise.resolve(undefined));
		await expect(awaitFlightOutcome(flight)).resolves.toEqual({ status: "resolved", result: undefined });
	});

	it("reports an owner abort", async () => {
		const controller = new AbortController();
		const flight = flightOf(new Promise<CompactionResult | undefined>(() => {}), controller.signal);
		const waiting = awaitFlightOutcome(flight);
		controller.abort();
		await expect(waiting).resolves.toEqual({ status: "aborted" });
	});

	it("reports a waiter abort", async () => {
		const controller = new AbortController();
		const flight = flightOf(new Promise<CompactionResult | undefined>(() => {}));
		const waiting = awaitFlightOutcome(flight, controller.signal);
		controller.abort();
		await expect(waiting).resolves.toEqual({ status: "aborted" });
	});

	it("maps an abort-shaped rejection to aborted", async () => {
		const flight = flightOf(
			Promise.reject(new Error("Summarization failed: The operation was aborted.")) as Promise<
				CompactionResult | undefined
			>,
		);
		await expect(awaitFlightOutcome(flight)).resolves.toEqual({ status: "aborted" });
	});

	it("reports other rejections as failures", async () => {
		const error = new Error("error code: 504");
		const flight = flightOf(Promise.reject(error) as Promise<CompactionResult | undefined>);
		await expect(awaitFlightOutcome(flight)).resolves.toEqual({ status: "failed", error });
	});
});

describe("dropDeadFlight", () => {
	it("drops an aborted, never-settling flight after the grace period", async () => {
		const controller = new AbortController();
		controller.abort();
		const session = {
			flight: {
				key: "k",
				startedAt: 0,
				notifiedDuplicate: false,
				ownerSignal: controller.signal,
				promise: new Promise<CompactionResult | undefined>(() => {}),
			},
		};
		await dropDeadFlight(session, 10);
		expect(session.flight).toBeUndefined();
	});

	it("keeps a healthy flight", async () => {
		const session = {
			flight: { key: "k", startedAt: 0, notifiedDuplicate: false, promise: Promise.resolve(undefined) },
		};
		const flight = session.flight;
		await dropDeadFlight(session, 10);
		expect(session.flight).toBe(flight);
	});
});
