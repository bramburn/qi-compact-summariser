import { describe, expect, it } from "vitest";
import { capabilityProviderName, classifyCompactionError } from "../src/errors.ts";

const SCALEDOWN_400 =
	'400: {"message":"Tool calls and tool messages are not supported","code":400, "metadata":{"provider_name":"ScaleDown"}}';

describe("classifyCompactionError", () => {
	it.each([
		["This operation was aborted", "abort"],
		["Summarization failed: The operation was aborted.", "abort"],
		["AbortError: The user aborted a request.", "abort"],
		[SCALEDOWN_400, "capability"],
		["400: tool messages are not supported", "capability"],
		["generation hit the token cap and the summary is incomplete", "length"],
		["stopReason=length", "length"],
		["Summarization failed: error code: 504", "transient"],
		["request timed out", "transient"],
		["read ECONNRESET", "transient"],
		["invalid api key (401)", "other"],
		["400 Bad Request", "other"],
		[42, "other"],
	])("%s => %s", (error, expected) => {
		expect(classifyCompactionError(error)).toBe(expected);
	});

	it("classifies the exact incident trace strings", () => {
		expect(classifyCompactionError(new Error("Summarization failed: error code: 504"))).toBe("transient");
		expect(classifyCompactionError(new Error("Summarization failed: The operation was aborted."))).toBe("abort");
		expect(classifyCompactionError(new Error(SCALEDOWN_400))).toBe("capability");
	});

	it("checks abort before transient and capability before other", () => {
		// Contains both an abort marker and a gateway code: abort wins, silently.
		expect(classifyCompactionError(new Error("504 after the operation was aborted"))).toBe("abort");
	});
});

describe("capabilityProviderName", () => {
	it("extracts the provider name from the ScaleDown body", () => {
		expect(capabilityProviderName(new Error(SCALEDOWN_400))).toBe("ScaleDown");
	});

	it("returns undefined when there is no provider metadata", () => {
		expect(capabilityProviderName(new Error("400 tool messages not supported"))).toBeUndefined();
	});
});
