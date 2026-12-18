/**
 * Error classification for compaction failures.
 *
 * Classification only: there is no retry, backoff, chunking, or budget logic
 * here (R-SUMMODEL-006). Callers use the class to choose *which single
 * warning* to emit and whether the summariser can ever work for this session.
 *
 * Ordering matters:
 * - abort wins over everything: an abort is a superseded compaction, not a
 *   failure, and must stay silent (R-SUMMODEL-009).
 * - capability wins over transient: a 400 rejecting tool messages is a
 *   permanent model-choice error even though it is an HTTP 4xx, not a
 *   gateway timeout.
 * - length is the host's "summary is incomplete" refusal.
 * - transient is the gateway/timeout family (R-SUMMODEL-021).
 */

export type CompactionErrorClass = "abort" | "transient" | "capability" | "billing" | "request" | "length" | "other";

const ABORT = /\bAbortError\b|operation was aborted|request was aborted|was aborted|aborted\b|compaction cancelled/i;
const CAPABILITY =
	/\b4\d\d\b[^\n]*tool (calls|messages)|tool (calls|messages)[^\n]*not supported|\b400\b[^\n]*stream(?:ing)?[^\n]*(?:not\s+supported|unsupported|reject|disallow)|stream(?:ing)?[^\n]*(?:not\s+supported|unsupported|reject|disallow)[^\n]*\b400\b/i;
const BILLING = /\b402\b|insufficient (?:credit|credits|balance|quota)|payment required/i;
const REQUEST = /\b422\b|invalid request body|malformed (?:request|body)|no input text/i;
const LENGTH = /hit the token cap|stopReason.*length|summary is incomplete/i;
const TRANSIENT =
	/\b50[0234]\b|timed?\s?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|network error/i;

function errorText(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Total abort detection over wrapped and cause-chained errors.
 *
 * Fetch/undici aborts surface as `DOMException` with `name === "AbortError"`,
 * as a plain `Error("Summarization failed: The operation was aborted.")`, or
 * wrapped around either in `cause`. Abort is a cancellation, not a provider
 * failure, so detection must walk the chain and terminate on cycles.
 */
export function isAbortError(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		if (current.name === "AbortError" || current.name === "CompactionAbortedError") return true;
		const code = (current as { code?: unknown }).code;
		if (code === "aborted" || code === "ABORT_ERR") return true;
		if (ABORT.test(current.message)) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return typeof current === "string" && ABORT.test(current);
}

export function classifyCompactionError(error: unknown): CompactionErrorClass {
	const text = errorText(error);
	// Abort wins over transient/capability matching when both could apply.
	if (isAbortError(error) || ABORT.test(text)) return "abort";
	if (CAPABILITY.test(text)) return "capability";
	if (BILLING.test(text)) return "billing";
	if (REQUEST.test(text)) return "request";
	if (LENGTH.test(text)) return "length";
	if (TRANSIENT.test(text)) return "transient";
	return "other";
}

/**
 * Best-effort provider name from a capability error body, e.g.
 * `{"metadata":{"provider_name":"ScaleDown"}}`. Used only for advisory text.
 */
export function capabilityProviderName(error: unknown): string | undefined {
	const text = errorText(error);
	const match = /"provider_name"\s*:\s*"([^"]+)"/i.exec(text);
	return match?.[1];
}
