/**
 * Single decision point: which model summarises, and whether this extension
 * should act at all.
 *
 * A qi session has two compaction-model arguments:
 * 1. qi's built-in `compactionModel` setting (read by the host when this
 *    extension abstains);
 * 2. this extension's selection (session, then `QI_COMPACT_MODEL`, then the
 *    persisted state file).
 *
 * R-SUMMODEL-016: precedence is session > env > state, and an extension
 * selection that equals qi's setting abstains instead of overriding, so
 * host-only behaviour (`replayPrefix`, host credentials, future host changes)
 * is preserved.
 *
 * Callers must never compare refs themselves; use `sameModel()`.
 */

import type { Api, Model } from "@bramburn/qi-ai";
import type { ModelRegistry } from "@bramburn/qi-coding-agent";
import {
	COMPACT_MODEL_ENV,
	resolveAttempt,
	type Selection,
	type SelectionSource,
	selectionAttempts,
} from "./resolve.ts";
import type { SummariserSession } from "./session.ts";

export type PlanSource = SelectionSource;

export type SummariserPlan =
	| {
			kind: "abstain";
			reason: "no-selection" | "matches-host";
			hostRef?: string;
			source?: PlanSource;
	  }
	| {
			kind: "use";
			model: Model<Api>;
			provider: string;
			modelId: string;
			source: PlanSource;
			hostRef?: string;
			overridesHost: boolean;
	  };

export interface SelectionInput {
	registry: ModelRegistry;
	session: SummariserSession;
	state: { provider: string | null; modelId: string | null };
	env?: string;
}

/** Resolve the extension's own selection. Kept separate so the command can display it. */
export function resolveExtensionSelection(
	input: SelectionInput,
): { model: Model<Api>; selection: Selection } | undefined {
	return resolveAttempt(
		input.registry,
		selectionAttempts({
			session: input.session.selection,
			env: input.env ?? process.env[COMPACT_MODEL_ENV],
			state: toRef(input.state),
		}),
	);
}

export function planSummariser(
	input: SelectionInput & {
		hostRef?: string;
	},
): SummariserPlan {
	const hostRef = normalizeRef(input.hostRef);
	const resolved = resolveExtensionSelection(input);

	if (!resolved) {
		return { kind: "abstain", reason: "no-selection", hostRef };
	}

	const { model, selection } = resolved;

	if (hostRef && sameModel(hostRef, selection)) {
		return { kind: "abstain", reason: "matches-host", hostRef, source: selection.source };
	}

	return {
		kind: "use",
		model,
		provider: selection.provider,
		modelId: selection.modelId,
		source: selection.source,
		hostRef,
		overridesHost: hostRef !== undefined,
	};
}

function toRef(state: SelectionInput["state"]): { provider: string; modelId: string } | undefined {
	return state.provider && state.modelId ? { provider: state.provider, modelId: state.modelId } : undefined;
}

function normalizeRef(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : undefined;
}

/** Bare host refs match on model id only; provider-qualified refs match on both. */
export function sameModel(hostRef: string, selection: { provider?: string; modelId: string }): boolean {
	const slash = hostRef.indexOf("/");
	if (slash === -1) return hostRef.toLowerCase() === selection.modelId.toLowerCase();

	const provider = hostRef.slice(0, slash).toLowerCase();
	const modelId = hostRef.slice(slash + 1).toLowerCase();
	if (modelId !== selection.modelId.toLowerCase()) return false;
	return !selection.provider || provider === selection.provider.toLowerCase();
}
