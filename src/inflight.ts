/**
 * Single-flight primitives for compaction (R-SUMMODEL-019, ADR-0006).
 *
 * Pure concurrency control: no retries, no chunking, no budget logic
 * (R-SUMMODEL-006). A flight is a live promise, so all state is in memory and
 * nothing is persisted.
 */

import type { CompactionResult } from "@bramburn/qi-coding-agent";

export interface CompactionFlight {
	/** Identity of the preparation being summarised; equal keys coalesce. */
	key: string;
	startedAt: number;
	/** Always resolves; never rejects, so coalesced waiters cannot leak. */
	promise: Promise<CompactionResult | undefined>;
	/** One info notice per duplicate burst (R-SUMMODEL-020). */
	notifiedDuplicate: boolean;
}

interface MessageIdentity {
	role?: unknown;
	timestamp?: unknown;
}

interface PreparationIdentity {
	firstKeptEntryId?: unknown;
	messagesToSummarize?: unknown;
	turnPrefixMessages?: unknown;
	previousSummary?: unknown;
	isSplitTurn?: unknown;
}

function identityOf(message: unknown): string {
	if (typeof message !== "object" || message === null) return "?";
	const { role, timestamp } = message as MessageIdentity;
	return `${typeof role === "string" ? role : "?"}@${typeof timestamp === "number" ? timestamp : "?"}`;
}

/**
 * Derive a stable key from the hook's preparation.
 *
 * `CompactionPreparation` exposes `firstKeptEntryId`, the messages to
 * summarise, the split-turn flag, and the previous summary. Two invocations
 * describing the same work share all of these; a threshold-triggered
 * compaction that raced a manual one usually differs in the cut point or the
 * message set, in which case the guard serialises instead of coalescing.
 *
 * Unknown shapes fall back to a constant key: coalescing all concurrent flights
 * in one session is still correct because the host serialises per session.
 */
export function flightKey(preparation: unknown): string {
	if (typeof preparation !== "object" || preparation === null) return "default";
	const p = preparation as PreparationIdentity;
	const messages = p.messagesToSummarize;
	if (!Array.isArray(messages)) return "default";

	const first = messages[0];
	const last = messages[messages.length - 1];
	const previous = p.previousSummary;
	return [
		typeof p.firstKeptEntryId === "string" ? p.firstKeptEntryId : "?",
		Array.isArray(p.turnPrefixMessages) ? p.turnPrefixMessages.length : 0,
		messages.length,
		identityOf(first),
		identityOf(last),
		p.isSplitTurn === true ? "split" : "whole",
		typeof previous === "string" ? previous.length : 0,
	].join("|");
}

const TRANSIENT =
	/\b50[234]\b|timed?\s?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|network error/i;

/** True for gateway/provider transient failures worth naming in the warning. */
export function isTransientProviderError(error: unknown): boolean {
	const text = error instanceof Error ? error.message : String(error);
	return TRANSIENT.test(text);
}
