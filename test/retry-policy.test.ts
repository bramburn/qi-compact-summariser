import { describe, expect, it } from "vitest";
import { readHostRetryPolicy } from "../src/retry-policy.ts";

function reader(policy: unknown) {
	return { getRetrySettings: () => policy } as never;
}

describe("readHostRetryPolicy", () => {
	it("passes through qi's settings.retry policy", () => {
		expect(
			readHostRetryPolicy({ cwd: process.cwd() }, reader({ enabled: true, maxRetries: 3, baseDelayMs: 2000 })),
		).toEqual({
			enabled: true,
			maxRetries: 3,
			baseDelayMs: 2000,
		});
	});

	it("keeps a disabled policy disabled (no silent retries)", () => {
		expect(
			readHostRetryPolicy({ cwd: process.cwd() }, reader({ enabled: false, maxRetries: 3, baseDelayMs: 2000 })),
		).toEqual({
			enabled: false,
			maxRetries: 3,
			baseDelayMs: 2000,
		});
	});

	it("normalises junk values instead of throwing", () => {
		expect(
			readHostRetryPolicy(
				{ cwd: process.cwd() },
				reader({ enabled: true, maxRetries: Number.NaN, baseDelayMs: Number.POSITIVE_INFINITY }),
			),
		).toEqual({ enabled: true, maxRetries: 0, baseDelayMs: 2000 });
		expect(
			readHostRetryPolicy({ cwd: process.cwd() }, reader({ enabled: true, maxRetries: -5, baseDelayMs: -1 })),
		).toEqual({
			enabled: true,
			maxRetries: 0,
			baseDelayMs: 0,
		});
	});

	it("degrades to undefined when the settings reader throws", () => {
		const throwing = {
			getRetrySettings: () => {
				throw new Error("settings unreadable");
			},
		} as never;
		expect(readHostRetryPolicy({ cwd: process.cwd() }, throwing)).toBeUndefined();
	});

	it("degrades to undefined when the policy is missing", () => {
		expect(readHostRetryPolicy({ cwd: process.cwd() }, reader(undefined))).toBeUndefined();
	});
});
