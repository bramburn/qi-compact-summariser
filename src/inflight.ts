/**
 * Single-flight primitives for compaction (R-SUMMODEL-019/025, ADR-0006).
 *
 * Pure concurrency control: no retries, no chunking, no budget logic
 * (R-SUMMODEL-006). A flight is a live promise, so all state is in memory and
 * nothing is persisted.
 */

import type { CompactionResult } from "@bramburn/qi-coding-agent";
import { debugLog } from "./debug.ts";
import { classifyCompactionError, isAbortError } from "./errors.ts";

export interface CompactionFlight {
	/** Identity of the preparation being summarised; equal keys coalesce. */
	key: string;
	startedAt: number;
	/** Always resolves; never rejects, so coalesced waiters cannot leak. */
	promise: Promise<CompactionResult | undefined>;
	/** One info notice per duplicate burst (R-SUMMODEL-020). */
	notifiedDuplicate: boolean;
	/**
	 * The owner's abort signal (R-SUMMODEL-025). A waiter must never block
	 * forever on a flight whose owner was aborted: the owner's `compact()` may
	 * reject, hang, or ignore the signal entirely.
	 */
	ownerSignal?: AbortSignal;
	/** Distinguishes turn-prefix vs full-summary preparations when the host does. */
	kind?: string;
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
	/** Forward-compatible kind discriminators some hosts may expose. */
	mode?: unknown;
	isPrefix?: unknown;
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
 * Unknown shapes fall back to a constant key; `"default"` flights always
 * serialise rather than coalesce (see the guard in `summarise.ts`).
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

/**
 * Classify the kind of work a preparation describes.
 *
 * The host's current `CompactionPreparation` has no explicit mode field: a
 * split turn carries `turnPrefixMessages` and `isSplitTurn`. Future hosts may
 * expose `mode` / `isPrefix`, which are honoured first. Unknown shapes map to
 * `"full"` so same-key, same-kind flights still coalesce; a genuinely
 * different kind serialises even when the entry list is identical.
 */
export function flightKind(preparation: unknown): string {
	if (typeof preparation !== "object" || preparation === null) return "unknown";
	const p = preparation as PreparationIdentity;
	if (typeof p.mode === "string" && p.mode.length > 0) return p.mode;
	if (typeof p.isPrefix === "boolean") return p.isPrefix ? "turn-prefix" : "full";
	if (p.isSplitTurn === true && Array.isArray(p.turnPrefixMessages) && p.turnPrefixMessages.length > 0) {
		return "turn-prefix";
	}
	return "full";
}

/**
 * Typed flight outcome: a waiter must be able to tell an abort (cancel
 * silently, or retry fresh when only the owner died) from a genuine failure.
 */
export type FlightOutcome =
	| { status: "resolved"; result: CompactionResult | undefined }
	| { status: "aborted" }
	| { status: "failed"; error: unknown };

/**
 * Await a flight without ever blocking forever on a dead owner
 * (R-SUMMODEL-025).
 *
 * Returns an outcome instead of a bare result, so callers can distinguish the
 * OWNER aborting from the WAITER aborting from an owner rejection. The
 * flight's own `finally` still clears `session.flight`, so a later invocation
 * starts fresh. Aborts are silent (R-SUMMODEL-009).
 */
export async function awaitFlightOutcome(flight: CompactionFlight, waiterSignal?: AbortSignal): Promise<FlightOutcome> {
	const ownerSignal = flight.ownerSignal;
	return new Promise<FlightOutcome>((resolve) => {
		let settled = false;
		const finish = (outcome: FlightOutcome) => {
			if (settled) return;
			settled = true;
			ownerSignal?.removeEventListener("abort", onAbort);
			waiterSignal?.removeEventListener("abort", onAbort);
			resolve(outcome);
		};
		const onAbort = () => {
			debugLog(`flight ${flight.key}: waiter released by abort (owner=${ownerSignal?.aborted === true})`);
			finish({ status: "aborted" });
		};

		flight.promise.then(
			(result) => finish({ status: "resolved", result }),
			(error) => finish(isAbortError(error) ? { status: "aborted" } : { status: "failed", error }),
		);
		ownerSignal?.addEventListener("abort", onAbort, { once: true });
		waiterSignal?.addEventListener("abort", onAbort, { once: true });
		if (ownerSignal?.aborted || waiterSignal?.aborted) {
			debugLog(`flight ${flight.key}: waiter released by abort (owner=${ownerSignal?.aborted === true})`);
			finish({ status: "aborted" });
		}
	});
}

/**
 * Compatibility wrapper for callers that only need the result. Resolves
 * `undefined` for aborts and failures alike; use {@link awaitFlightOutcome}
 * when the distinction matters.
 */
export async function awaitFlight(
	flight: CompactionFlight,
	waiterSignal?: AbortSignal,
): Promise<CompactionResult | undefined> {
	const outcome = await awaitFlightOutcome(flight, waiterSignal);
	return outcome.status === "resolved" ? outcome.result : undefined;
}

/**
 * Give a possibly-dead flight a bounded grace to settle before dropping it
 * (R-SUMMODEL-025). `awaitFlight` returns immediately on abort, so this race
 * only matters when the host ignored the abort and is still working.
 */
export async function dropDeadFlight(session: { flight?: CompactionFlight }, graceMs = 250): Promise<void> {
	const active = session.flight;
	if (!active?.ownerSignal?.aborted) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		active.promise.then(
			() => undefined,
			() => undefined,
		),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, graceMs);
		}),
	]);
	if (timer !== undefined) clearTimeout(timer);
	if (session.flight === active) {
		debugLog(`flight ${active.key}: dropped after owner abort without settling`);
		session.flight = undefined;
	}
}

/**
 * True for gateway/provider transient failures worth naming in the warning.
 * Thin wrapper over the shared taxonomy so existing callers and tests keep
 * working (R-SUMMODEL-021).
 */
export function isTransientProviderError(error: unknown): boolean {
	return classifyCompactionError(error) === "transient";
}
