import { describe, expect, it } from "vitest";
import { capabilityProviderName, classifyCompactionError, isAbortError } from "../src/errors.ts";

const SCALEDOWN_400 =
	'400: {"message":"Tool calls and tool messages are not supported","code":400, "metadata":{"provider_name":"ScaleDown"}}';

describe("classifyCompactionError", () => {
	it.each([
		["This operation was aborted", "abort"],
		["Summarization failed: The operation was aborted.", "abort"],
		["Operation aborted", "abort"],
		["Operation was aborted", "abort"],
		["AbortError: The user aborted a request.", "abort"],
		[SCALEDOWN_400, "capability"],
		["400: tool messages are not supported", "capability"],
		["400: Streaming is not supported for this model", "capability"],
		["Streaming is not supported (400)", "capability"],
		["generation hit the token cap and the summary is incomplete", "length"],
		["stopReason=length", "length"],
		["Summarization failed: error code: 504", "transient"],
		["Summarization failed: 429: Max queue length has been reached", "rate_limit"],
		['429: {"detail":"Max queue length has been reached"}', "rate_limit"],
		["Too Many Requests", "rate_limit"],
		["rate limit exceeded", "rate_limit"],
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

describe("isAbortError", () => {
	it("detects the wrapped host message", () => {
		expect(isAbortError(new Error("Summarization failed: The operation was aborted."))).toBe(true);
	});

	it("detects a DOMException AbortError", () => {
		expect(isAbortError(new DOMException("This operation was aborted", "AbortError"))).toBe(true);
	});

	it("detects abort codes", () => {
		const error = Object.assign(new Error("cancelled"), { code: "ABORT_ERR" });
		expect(isAbortError(error)).toBe(true);
	});

	it("walks the cause chain", () => {
		const cause = new DOMException("This operation was aborted", "AbortError");
		const wrapped = new Error("Summarization failed: outer", { cause });
		expect(isAbortError(wrapped)).toBe(true);
	});

	it("terminates on a cause cycle", () => {
		const first = new Error("first");
		const second = new Error("second", { cause: first });
		(first as Error & { cause?: unknown }).cause = second;
		expect(isAbortError(first)).toBe(false);
	});

	it("detects the host tool layer's bare abort message", () => {
		expect(isAbortError(new Error("Operation aborted"))).toBe(true);
		expect(isAbortError(new Error("Operation was aborted"))).toBe(true);
	});

	it("detects structured (non-Error) abort rejections", () => {
		expect(isAbortError({ name: "AbortError", message: "stopped" })).toBe(true);
		expect(isAbortError({ code: "ABORTED", message: "stopped" })).toBe(true);
		expect(isAbortError({ message: "Operation aborted" })).toBe(true);
		expect(isAbortError({ message: "boom" })).toBe(false);
	});

	it("detects abort strings", () => {
		expect(isAbortError("The operation was aborted.")).toBe(true);
	});

	it.each([
		"error code: 504",
		"400 Bad Request",
		"generation hit the token cap and the summary is incomplete",
		"invalid api key (401)",
	])("does not treat %s as an abort", (error) => {
		expect(isAbortError(new Error(error))).toBe(false);
	});

	it("classifies cause-chained aborts through the taxonomy", () => {
		const wrapped = new Error("Summarization failed: outer", {
			cause: Object.assign(new Error("socket closed"), { code: "aborted" }),
		});
		expect(classifyCompactionError(wrapped)).toBe("abort");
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

describe("ScaleDown status mapping", () => {
	it("classifies 402 as billing", () => {
		expect(classifyCompactionError(new Error('402: {"message":"Insufficient credits"}'))).toBe("billing");
	});

	it("classifies 422 and no-input-text 400s as request errors", () => {
		expect(classifyCompactionError(new Error("422: malformed request body"))).toBe("request");
		expect(classifyCompactionError(new Error('400: {"message":"no input text"}'))).toBe("request");
	});

	it("keeps 500/504 transient", () => {
		expect(classifyCompactionError(new Error("error code: 504"))).toBe("transient");
		expect(classifyCompactionError(new Error("500: inference unavailable"))).toBe("transient");
	});
});
