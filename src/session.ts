/**
 * Per-session extension state.
 *
 * ADR-0010: qi's `compactionModel` setting is the single persisted argument.
 * `selection` is only a volatile fallback set when a settings write fails (it
 * dies with the session and is never persisted). `proactiveThreshold` is still
 * hydrated from the extension state file (v4, ADR-0008).
 */

import type { ExtensionContext, ModelRegistry } from "@bramburn/qi-coding-agent";
import type { Candidate } from "./candidates.ts";
import { loadSelection } from "./config.ts";
import type { CompactionFlight } from "./inflight.ts";
import type { ModelRef } from "./resolve.ts";

export interface SummariserSession {
	/** Volatile fallback used only after a failed qi-settings write (ADR-0010). */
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
	/** Settings/persist-failure warning already shown in this session (ADR-0007/0010). */
	warnedPersist?: boolean;
	/** Migration notice already shown in this session (ADR-0007/0010). */
	reportedMigration?: boolean;
	/** Import/supersede notice already shown in this session (ADR-0010). */
	reportedImport?: boolean;
	/** In-flight extension compaction, if any (R-SUMMODEL-019, ADR-0006). */
	flight?: CompactionFlight;
	/**
	 * Providers whose ScaleDown direct non-streaming transport was registered
	 * (ADR-0013). Direct refs from other providers keep the R-SUMMODEL-035 guard.
	 */
	scaledownTransportProviders: Set<string>;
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
	/**
	 * When the host last discarded one of our summariser flights in favour of a
	 * newer compaction request (ADR-0014). Gates the proactive trigger for
	 * `SUPERSEDE_COOLDOWN_MS`; never persisted.
	 */
	lastSupersedeAt?: number;
	/** Supersede notice already shown in the current burst (ADR-0014). */
	supersedeNotifiedAt?: number;
	/** Persisted proactive threshold (state v3); env overrides it. */
	proactiveThreshold?: number;
}

export function createSummariserSession(): SummariserSession {
	return {
		candidates: [],
		warnedRefs: new Set(),
		capabilityBlockedRefs: new Set(),
		scaledownTransportProviders: new Set(),
	};
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Hydrate the session cache from the persisted state file and the v3 -> v4
 * import (ADR-0010).
 *
 * Never throws: a broken or unreadable state file is reported once and the
 * session continues. A v3 selection that could not be imported (settings write
 * failed) becomes a volatile fallback for this session so the user's choice is
 * not lost; the import retries next load.
 */
export async function hydrateSessionState(
	session: SummariserSession,
	ctx: ExtensionContext,
	deps: { writer?: import("./host-setting.ts").HostSettingsWriter } = {},
): Promise<void> {
	let loaded: Awaited<ReturnType<typeof loadSelection>>;
	try {
		loaded = await loadSelection({ cwd: ctx.cwd, writer: deps.writer });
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
			`Compaction summariser state upgraded to version 4 (was version ${loaded.migratedFrom}; ADR-0007/0010).`,
			"info",
		);
	}

	if (loaded.importOutcome === "superseded" && !session.reportedImport) {
		session.reportedImport = true;
		ctx.ui.notify(
			"Compaction summariser selection discarded: qi's compactionModel setting already exists and wins (ADR-0010).",
			"info",
		);
	}
	if (loaded.importOutcome === "imported" && !session.reportedImport) {
		session.reportedImport = true;
		ctx.ui.notify(
			"Compaction summariser selection imported into qi's compactionModel setting (applies to all sessions; ADR-0010).",
			"info",
		);
	}

	// A legacy selection that could not be imported is used for this session
	// only. Never persist it again.
	if (loaded.legacySelection) {
		session.selection = loaded.legacySelection;
	}
	if (loaded.state.proactiveThreshold !== undefined) {
		session.proactiveThreshold = loaded.state.proactiveThreshold;
	}
}
