/**
 * Per-session extension state.
 *
 * Pure advisory cache: `selection` is hydrated from the persisted v2 state
 * file on `session_start` and written through to disk on every change, so the
 * choice survives process restarts and works under both Bun and Node
 * (ADR-0007). Disk is always the source of truth; on write failure the
 * in-memory value is kept for this session and the user is notified once.
 */

import type { ExtensionContext, ModelRegistry } from "@bramburn/qi-coding-agent";
import type { Candidate } from "./candidates.ts";
import { loadSelection } from "./config.ts";
import type { CompactionFlight } from "./inflight.ts";
import type { ModelRef } from "./resolve.ts";

export interface SummariserSession {
	/** Effective selection for this session (hydrated from disk, then overridden by `/compact-model`). */
	selection?: ModelRef;
	/** Last registry snapshot, refreshed on `session_start`. */
	candidates: Candidate[];
	registry?: ModelRegistry;
	/** Refs already reported as unresolvable, so warnings do not repeat. */
	warnedRefs: Set<string>;
	/** State-file problems already reported. */
	reportedProblem?: string;
	/** Override advisory already shown in this session. */
	warnedOverride?: boolean;
	/** Persist-failure warning already shown in this session (ADR-0007). */
	warnedPersist?: boolean;
	/** Migration notice already shown in this session (ADR-0007). */
	reportedMigration?: boolean;
	/** In-flight extension compaction, if any (R-SUMMODEL-019, ADR-0006). */
	flight?: CompactionFlight;
	/**
	 * Summariser refs that rejected tool messages with a permanent 4xx
	 * (R-SUMMODEL-024). The extension abstains for these for the rest of the
	 * session so qi's built-in compaction can recover.
	 */
	capabilityBlockedRefs: Set<string>;
	/** Actionable capability warning already shown in this session. */
	warnedCapability?: boolean;
	/** qi-compactionModel capability advisory already shown in this session. */
	warnedHostCapability?: boolean;
	/**
	 * Deferred for a pending proactive compaction (R-SUMMODEL-022/023). Settled
	 * when the summariser call starts/settles or the host reports a result.
	 */
	proactiveWait?: { promise: Promise<void>; resolve: () => void };
	/** Usage ratio of the last proactive notice, for the 5-point band. */
	proactiveNotifiedAt?: number;
	/** Persisted proactive threshold (state v3); env overrides it. */
	proactiveThreshold?: number;
}

export function createSummariserSession(): SummariserSession {
	return { candidates: [], warnedRefs: new Set(), capabilityBlockedRefs: new Set() };
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Hydrate the session cache from the persisted state file.
 *
 * Never throws: a broken or unreadable state file is reported once and the
 * session continues with no persisted selection. A v1 file is upgraded lazily
 * by `loadSelection()` (ADR-0007).
 */
export async function hydrateSessionState(session: SummariserSession, ctx: ExtensionContext): Promise<void> {
	let loaded: Awaited<ReturnType<typeof loadSelection>>;
	try {
		loaded = await loadSelection();
	} catch (error) {
		const problem = `Could not load the compaction summariser selection: ${describeError(error)}. Using the session model.`;
		if (session.reportedProblem !== problem) {
			session.reportedProblem = problem;
			ctx.ui.notify(problem, "warning");
		}
		return;
	}

	if (loaded.problem && session.reportedProblem !== loaded.problem) {
		session.reportedProblem = loaded.problem;
		ctx.ui.notify(loaded.problem, "warning");
	}

	if (loaded.migratedFrom !== undefined && !session.reportedMigration) {
		session.reportedMigration = true;
		ctx.ui.notify(
			`Compaction summariser state upgraded to version 3 (was version ${loaded.migratedFrom}; ADR-0007).`,
			"info",
		);
	}

	if (loaded.state.selection) {
		session.selection = loaded.state.selection;
	}
	if (loaded.state.proactiveThreshold !== undefined) {
		session.proactiveThreshold = loaded.state.proactiveThreshold;
	}
}
