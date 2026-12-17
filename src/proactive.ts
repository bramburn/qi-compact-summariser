/**
 * Proactive threshold compaction and the turn gate (R-SUMMODEL-022/023,
 * ADR-0008).
 *
 * The extension starts a background summary shortly before the context limit
 * (default 75% instead of the host's own 80% threshold), then holds the next
 * turn until that summary call settles. Everything here is inert unless an
 * extension summariser selection is effective: with no selection the host owns
 * compaction exactly as if this extension were absent.
 *
 * Honest limits (ADR-0008): the extension cannot change the host's own
 * `compaction.thresholdRatio`, cannot observe a background result that the
 * host discards as stale (no callback fires), and cannot force the hot-swap to
 * happen earlier than the host's next safe boundary.
 */

import type { ExtensionContext } from "@bramburn/qi-coding-agent";
import { debugLog } from "./debug.ts";
import { planSummariser } from "./effective.ts";
import { classifyCompactionError, isAbortError } from "./errors.ts";
import { readHostCompactionModel } from "./host-setting.ts";
import { awaitFlightOutcome } from "./inflight.ts";
import { isUnsupportedScaleDownDirect } from "./providers/scaledown.ts";
import { resolveScaleDownApiKey, resolveScaleDownDirectMode } from "./scaledown-direct.ts";
import type { SummariserSession } from "./session.ts";

export const DEFAULT_THRESHOLD = 0.75;
/** Re-notify only after usage grows another 5 percentage points. */
export const NOTIFY_BAND = 0.05;
/** Lowest and highest accepted thresholds. */
export const MIN_THRESHOLD = 0.5;
export const MAX_THRESHOLD = 0.95;
/**
 * Upper bound on waiting for a proactive summariser call to *start*. The host
 * resolves auth before invoking `session_before_compact`, and there is no
 * callback for a stale-discarded background result, so this wait must be
 * bounded (ADR-0008).
 */
export const PROACTIVE_READY_TIMEOUT_MS = 2_000;

export type Threshold = number | "off";

/**
 * Effective threshold: `QI_COMPACT_THRESHOLD` (including `off`) overrides the
 * persisted v3 value, which overrides the default. Finite values are clamped
 * into `[0.5, 0.95]`; non-numeric input falls back to the default.
 */
export function resolveThreshold(env: NodeJS.ProcessEnv, persisted?: number): Threshold {
	const raw = env.QI_COMPACT_THRESHOLD?.trim();
	if (raw !== undefined && raw.toLowerCase() === "off") return "off";

	const candidate = raw !== undefined && raw.length > 0 ? Number(raw) : (persisted ?? DEFAULT_THRESHOLD);
	if (!Number.isFinite(candidate)) return DEFAULT_THRESHOLD;
	return Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, candidate));
}

/** Usage ratio from the host's token counts, or undefined when unknown. */
export function usageRatio(usedTokens: number | undefined, contextWindow: number | undefined): number | undefined {
	if (!usedTokens || !contextWindow || contextWindow <= 0) return undefined;
	return usedTokens / contextWindow;
}

/** Ratio from the host's `ContextUsage`, preferring its own percentage. */
export function ratioFromUsage(usage: {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}): number | undefined {
	if (typeof usage.percent === "number" && Number.isFinite(usage.percent)) return usage.percent / 100;
	return usageRatio(usage.tokens ?? undefined, usage.contextWindow);
}

/**
 * Release a pending proactive wait. Called when the summariser call starts,
 * settles, or the host reports a compaction result.
 */
export function settleProactive(session: SummariserSession): void {
	const wait = session.proactiveWait;
	if (!wait) return;
	session.proactiveWait = undefined;
	wait.resolve();
}

/** Host messages that mean "there was nothing to do", not a failure. */
const HOST_SKIP = /Nothing to compact|Already compacted|nothing to summarize|no valid cut point/i;

function isSilentProactiveError(error: unknown): boolean {
	if (isAbortError(error) || classifyCompactionError(error) === "abort") return true;
	const message = error instanceof Error ? error.message : String(error);
	return HOST_SKIP.test(message);
}

/**
 * `ctx.compact({ background: true, onError })` handler. Aborts (including a
 * watcher flight superseded by a manual `/compact`) and the host's typed-skip
 * messages are silent no-ops: no warning, no retry, no capability block
 * (R-SUMMODEL-009/022, ADR-0012).
 */
export function handleProactiveCompactError(session: SummariserSession, error: unknown): void {
	if (isSilentProactiveError(error)) {
		debugLog("proactive: background compaction ended silently (abort or host skip)");
	} else {
		debugLog(`proactive: background compaction failed (${error instanceof Error ? error.message : String(error)})`);
	}
	settleProactive(session);
}

export interface ProactiveDeps {
	readHostCompactionModel: (ctx: Pick<ExtensionContext, "cwd">) => string | undefined;
	env: NodeJS.ProcessEnv;
}

const defaultDeps: ProactiveDeps = {
	readHostCompactionModel,
	env: process.env,
};

/**
 * `turn_end`: start one background compaction when usage crosses the
 * threshold (R-SUMMODEL-022). Never throws.
 */
export async function handleTurnEnd(
	ctx: ExtensionContext,
	session: SummariserSession,
	deps: ProactiveDeps = defaultDeps,
): Promise<void> {
	try {
		const threshold = resolveThreshold(deps.env, session.proactiveThreshold);
		if (threshold === "off") return;
		if (session.flight || session.proactiveWait) return;

		const usage = ctx.getContextUsage();
		if (!usage) return;
		const ratio = ratioFromUsage(usage);
		if (ratio === undefined || ratio < threshold) return;

		// One notice per growth band, so a long-lived session does not spam.
		if (session.proactiveNotifiedAt !== undefined && ratio < session.proactiveNotifiedAt + NOTIFY_BAND) return;

		const plan = planSummariser({
			registry: ctx.modelRegistry,
			session,
			hostRef: deps.readHostCompactionModel(ctx),
		});
		if (plan.kind !== "use") return;
		// The direct route cannot stream on qi. It is usable only when this
		// extension's non-streaming transport is active (ADR-0013).
		if (isUnsupportedScaleDownDirect(plan.model)) {
			const directKey = await resolveScaleDownApiKey(ctx.modelRegistry, plan.model);
			if (resolveScaleDownDirectMode(plan.model, directKey) !== "direct") return;
		}

		const ref = `${plan.provider}/${plan.modelId}`;
		if (session.capabilityBlockedRefs.has(ref)) return;

		session.proactiveNotifiedAt = ratio;
		debugLog(`proactive: ratio=${ratio.toFixed(3)} threshold=${threshold} ref=${ref}`);

		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		session.proactiveWait = { promise, resolve };

		ctx.ui.notify(
			`Context at ${Math.round(ratio * 100)}% — pausing to summarise with ${ref} before the limit.`,
			"info",
		);
		ctx.compact({
			background: true,
			onComplete: () => settleProactive(session),
			onError: (error: unknown) => handleProactiveCompactError(session, error),
		});
	} catch (error) {
		// Proactive compaction is best-effort; a broken turn must not break the run.
		debugLog(`proactive: skipped (${error instanceof Error ? error.message : String(error)})`);
	}
}

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const promise = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	return {
		promise,
		cancel: () => {
			if (timer !== undefined) clearTimeout(timer);
		},
	};
}

/**
 * `turn_start`: the deliberate pause (R-SUMMODEL-023).
 *
 * If a proactive request was just issued, wait a bounded time for the
 * summariser flight to appear, then await the flight itself. An aborted owner
 * releases the gate via `awaitFlight`, so a superseded compaction cannot stall
 * the session.
 */
export async function handleTurnStart(ctx: ExtensionContext, session: SummariserSession): Promise<void> {
	const ready = session.proactiveWait;
	if (ready) {
		const guard = delay(PROACTIVE_READY_TIMEOUT_MS);
		await Promise.race([ready.promise, guard.promise]);
		guard.cancel();
		if (session.proactiveWait === ready) session.proactiveWait = undefined;
	}

	const flight = session.flight;
	if (!flight) return;
	debugLog(`gate: awaiting flight ${flight.key}`);
	const outcome = await awaitFlightOutcome(flight, ctx.signal);
	// An aborted flight must not stay populated: the owner may ignore its
	// signal and never settle, which would otherwise stall later compactions
	// (R-SUMMODEL-025, ADR-0008).
	if (outcome.status === "aborted" && session.flight === flight) {
		session.flight = undefined;
		debugLog(`gate: cleared aborted flight ${flight.key}`);
	}
	debugLog(`gate: flight ${flight.key} settled`);
}
