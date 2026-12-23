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
 * - rate_limit is HTTP 429 / provider queue-full (ScaleDown's "Max queue
 * length has been reached", W-47). qi retries these via the host policy, so
 * reaching this class means every attempt was throttled.
 * - transient is the gateway/timeout family (R-SUMMODEL-021).
 */

export type CompactionErrorClass =
	| "abort"
	| "rate_limit"
	| "transient"
	| "capability"
	| "billing"
	| "request"
	| "length"
	| "other";

const ABORT =
	/\bAbortError\b|operation (?:was )?aborted|request was aborted|was aborted|aborted\b|compaction cancelled/i;
const CAPABILITY =
	/\b4\d\d\b[^\n]*tool (calls|messages)|tool (calls|messages)[^\n]*not supported|\b400\b[^\n]*stream(?:ing)?[^\n]*(?:not\s+supported|unsupported|reject|disallow)|stream(?:ing)?[^\n]*(?:not\s+supported|unsupported|reject|disallow)[^\n]*\b400\b/i;
const BILLING = /\b402\b|insufficient (?:credit|credits|balance|quota)|payment required/i;
const REQUEST = /\b422\b|invalid request body|malformed (?:request|body)|no input text/i;
const LENGTH = /hit the token cap|stopReason.*length|summary is incomplete/i;
const RATE_LIMIT = /\b429\b|rate.?limit|too many requests|max queue length/i;
const TRANSIENT =
	/\b50[0234]\b|timed?\s?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|network error/i;

function errorText(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Total abort detection over wrapped and cause-chained errors.
 *
 * Fetch/undici aborts surface as `DOMException` with `name === "AbortError"`,
 * as a plain `Error("Summarization failed: The operation was aborted.")`, as
 * the host tool layer's bare `Error("Operation aborted")`, or wrapped around
 * any of those in `cause`. Abort is a cancellation, not a provider failure, so
 * detection must walk the chain and terminate on cycles.
 *
 * The walk is not limited to `Error` instances: a provider or transport may
 * reject with a plain object carrying `name`/`code`/`message` (a structured
 * rejection is still an abort).
 */
export function isAbortError(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current !== undefined && current !== null && !seen.has(current)) {
		seen.add(current);
		if (typeof current === "string") return ABORT.test(current);
		if (typeof current !== "object") return false;
		const shaped = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
		if (shaped.name === "AbortError" || shaped.name === "CompactionAbortedError") return true;
		if (shaped.code === "aborted" || shaped.code === "ABORT_ERR" || shaped.code === "ABORTED") return true;
		if (typeof shaped.message === "string" && ABORT.test(shaped.message)) return true;
		current = shaped.cause;
	}
	return false;
}

export function classifyCompactionError(error: unknown): CompactionErrorClass {
	const text = errorText(error);
	// Abort wins over transient/capability matching when both could apply.
	if (isAbortError(error) || ABORT.test(text)) return "abort";
	if (CAPABILITY.test(text)) return "capability";
	if (BILLING.test(text)) return "billing";
	if (REQUEST.test(text)) return "request";
	if (LENGTH.test(text)) return "length";
	if (RATE_LIMIT.test(text)) return "rate_limit";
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
