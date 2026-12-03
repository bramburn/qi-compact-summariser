/**
 * Opt-in structured diagnostics (`QI_COMPACT_DEBUG=1`).
 *
 * Permanent, gated logging: this is the diagnostic surface for the next
 * compaction incident. Never logs message content, prompts, or credentials —
 * only lifecycle facts (flight keys, error classes, ratios).
 */

export function debugLog(message: string): void {
	if (process.env.QI_COMPACT_DEBUG !== "1") return;
	console.error(`[qi-compact-summariser] ${message}`);
}
