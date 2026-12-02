import { describe, expect, it } from "vitest";
import { flightKey, isTransientProviderError } from "../src/inflight.ts";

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
