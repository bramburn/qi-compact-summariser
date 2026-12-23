/**
 * Host retry policy for summarisation calls (R-SUMMODEL-006 as amended).
 *
 * `compact()` forwards its `retry` argument straight to qi's
 * `retryAssistantCall()`, where an `undefined` policy means `maxAttempts = 0`:
 * no retries at all. Passing `undefined` therefore does NOT mean "use the host
 * default", it means "give up on the first failure" - which turned a transient
 * ScaleDown `429 Max queue length has been reached` into an immediate
 * session-model fallback (W-47).
 *
 * The extension passes qi's own `settings.retry` policy
 * (`SettingsManager.getRetrySettings()`) so retry behaviour, backoff, and the
 * abort-aware sleep stay host-owned exactly as qi's built-in compaction does:
 * the extension supplies the policy object, never a retry loop
 * (R-SUMMODEL-006).
 */

import type { RetryPolicy } from "@bramburn/qi-ai";
import { type ExtensionContext, SettingsManager } from "@bramburn/qi-coding-agent";

/** The documented surface this module needs from the host settings manager. */
export type HostRetrySettingsReader = Pick<SettingsManager, "getRetrySettings">;

/**
 * Read qi's retry policy for the current workspace. Never throws: an
 * unreadable or malformed settings file degrades to `undefined` (the previous
 * behaviour) so a settings problem cannot break compaction.
 */
export function readHostRetryPolicy(
	ctx: Pick<ExtensionContext, "cwd">,
	settings?: HostRetrySettingsReader,
): RetryPolicy | undefined {
	try {
		const reader = settings ?? SettingsManager.create(ctx.cwd);
		const policy = reader.getRetrySettings();
		if (!policy || typeof policy !== "object") return undefined;
		return {
			enabled: policy.enabled !== false,
			maxRetries: Number.isFinite(policy.maxRetries) ? Math.max(0, Math.floor(policy.maxRetries)) : 0,
			baseDelayMs: Number.isFinite(policy.baseDelayMs) ? Math.max(0, policy.baseDelayMs) : 2000,
		};
	} catch {
		return undefined;
	}
}
