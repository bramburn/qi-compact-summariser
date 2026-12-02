/**
 * Per-session extension state.
 *
 * Held in memory for the lifetime of the extension factory call. Everything in
 * here is advisory: the persisted state file remains the source of truth across
 * sessions.
 */

import type { ModelRegistry } from "@bramburn/qi-coding-agent";
import type { Candidate } from "./candidates.ts";
import type { CompactionFlight } from "./inflight.ts";
import type { ModelRef } from "./resolve.ts";

export interface SummariserSession {
	/** Selection made by `/compact-model` during this session. */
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
	/** In-flight extension compaction, if any (R-SUMMODEL-019, ADR-0006). */
	flight?: CompactionFlight;
}

export function createSummariserSession(): SummariserSession {
	return { candidates: [], warnedRefs: new Set() };
}
