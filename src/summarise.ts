/**
 * `session_before_compact` hook.
 *
 * Delegates to the host's exported `compact()` with a different model. The host
 * already owns budget clamping, chunked map-reduce, split-and-retry on length
 * failures, and the guard that refuses to persist a truncated summary. This
 * module adds model selection only; it must never reimplement any of that.
 *
 * The handler never throws. Any failure falls through to built-in compaction,
 * so a misconfigured extension cannot turn a benign compaction into a hard
 * failure.
 */

import type { ProviderHeaders } from "@bramburn/qi-ai";
import {
	type CompactionResult,
	type ExtensionContext,
	compact as hostCompact,
	type ModelRegistry,
	type SessionBeforeCompactEvent,
} from "@bramburn/qi-coding-agent";
import { loadSelection, stateFields } from "./config.ts";
import { debugLog } from "./debug.ts";
import { planSummariser, type SummariserPlan, sameModel } from "./effective.ts";
import { capabilityProviderName, classifyCompactionError } from "./errors.ts";
import { readHostCompactionModel } from "./host-setting.ts";
import { awaitFlight, type CompactionFlight, dropDeadFlight, flightKey, flightKind } from "./inflight.ts";
import { settleProactive } from "./proactive.ts";
import type { SummariserSession } from "./session.ts";
import { loadSummariserSettings, type SummariserSettings } from "./settings.ts";

export interface SummariserDeps {
	compact: typeof hostCompact;
}

/** Shape the host accepts from a `session_before_compact` handler. */
export interface CompactHookResult {
	compaction?: CompactionResult;
}

type ResolvedAuth = Awaited<ReturnType<ModelRegistry["getApiKeyAndHeaders"]>>;

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * `compact()` takes `Record<string, string>`, but provider headers allow `null`
 * to mean "delete this inherited header". Drop those entries.
 */
function sanitizeHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value !== null) result[key] = value;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

function reportStateProblemOnce(session: SummariserSession, ctx: ExtensionContext, problem: string | undefined): void {
	if (!problem || session.reportedProblem === problem) return;
	session.reportedProblem = problem;
	ctx.ui.notify(problem, "warning");
}

function warnUnavailableStateOnce(
	session: SummariserSession,
	ctx: ExtensionContext,
	state: { provider: string | null; modelId: string | null },
): void {
	if (!state.provider || !state.modelId) return;
	const ref = `${state.provider}/${state.modelId}`;
	if (session.warnedRefs.has(ref)) return;
	session.warnedRefs.add(ref);
	ctx.ui.notify(
		`Compaction summariser ${ref} is no longer available. Compaction is using the session model. Re-pick with /compact-model.`,
		"warning",
	);
}

function warnOverrideOnce(
	session: SummariserSession,
	ctx: ExtensionContext,
	plan: Extract<SummariserPlan, { kind: "use" }>,
): void {
	if (session.warnedOverride) return;
	session.warnedOverride = true;
	ctx.ui.notify(
		`Summarising with ${plan.provider}/${plan.modelId} (${plan.source}); qi's compaction model "${plan.hostRef}" is overridden. Run /compact-model host to defer to qi.`,
		"info",
	);
}

export async function handleSessionBeforeCompact(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	session: SummariserSession,
	deps: SummariserDeps = { compact: hostCompact },
): Promise<CompactHookResult | undefined> {
	if (event.signal.aborted) return undefined;

	let plan: SummariserPlan;
	try {
		const loaded = await loadSelection();
		reportStateProblemOnce(session, ctx, loaded.problem);
		const hostRef = readHostCompactionModel(ctx);
		const state = stateFields(loaded.state);
		plan = planSummariser({
			registry: ctx.modelRegistry,
			session,
			state,
			hostRef,
		});

		if (plan.kind === "abstain") {
			// "matches-host" and "no-selection with a host setting" both mean qi's
			// setting is the effective argument; stay silent and let the host act.
			if (plan.reason === "no-selection" && !plan.hostRef) {
				warnUnavailableStateOnce(session, ctx, state);
			}
			return undefined;
		}
	} catch (error) {
		ctx.ui.notify(
			`Compaction summariser selection failed: ${describeError(error)}. Using the session model.`,
			"warning",
		);
		return undefined;
	}

	const { model, provider, modelId } = plan;
	const hostRef = plan.hostRef;
	const ref = `${provider}/${modelId}`;

	// Capability abstention (R-SUMMODEL-024): a summariser that already rejected
	// tool messages can never summarise this session. Abstain silently so the
	// host's built-in path (session model, or qi's compactionModel) recovers.
	if (session.capabilityBlockedRefs.has(ref)) {
		debugLog(`hook: abstaining, ${ref} is capability-blocked`);
		return undefined;
	}

	// With no host setting, selecting the session model is a no-op; let the host
	// do exactly what it would have done without this extension installed. With a
	// host setting, the extension selection still has to override it.
	if (!plan.hostRef && ctx.model && ctx.model.provider === provider && ctx.model.id === modelId) {
		return undefined;
	}

	if (plan.overridesHost) warnOverrideOnce(session, ctx, plan);

	let auth: ResolvedAuth;
	try {
		auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	} catch (error) {
		ctx.ui.notify(
			`Could not resolve auth for compaction summariser ${ref}: ${describeError(error)}. Using the session model.`,
			"warning",
		);
		return undefined;
	}
	if (!auth.ok) {
		ctx.ui.notify(
			`Could not resolve auth for compaction summariser ${ref}: ${auth.error}. Using the session model.`,
			"warning",
		);
		return undefined;
	}

	const settings: SummariserSettings = await loadSummariserSettings(ctx.cwd).catch(() => ({}));

	// --- single-flight guard (R-SUMMODEL-019/020/025, ADR-0006) ---
	// Everything from here to the flight assignment is synchronous, so two
	// concurrent invocations cannot both create a flight.
	const key = flightKey(event.preparation);
	const kind = flightKind(event.preparation);
	debugLog(`hook key=${key} kind=${kind} reason=${event.reason}`);

	for (;;) {
		const active = session.flight;
		if (!active) break;

		// A flight whose owner was aborted may never settle (the host can ignore
		// its own signal). Never wait on it forever: give it a bounded grace and
		// start fresh, otherwise every later `/compact` coalesces into a corpse
		// and appears to do nothing (R-SUMMODEL-025).
		if (active.ownerSignal?.aborted) {
			debugLog(`hook: flight ${active.key} owner aborted; bounded grace`);
			await dropDeadFlight(session);
			if (event.signal.aborted) return undefined;
			continue;
		}

		// Coalesce only genuinely identical work. The `"default"` fallback key and
		// a differing kind both serialise: reusing the wrong result is worse than
		// waiting for a second call (R-SUMMODEL-025).
		if (active.key === key && key !== "default" && active.kind === kind) {
			// Duplicate of the running compaction: reuse its result, never issue a
			// second summarisation call.
			if (event.signal.aborted) return undefined;
			if (!active.notifiedDuplicate) {
				active.notifiedDuplicate = true;
				ctx.ui.notify(
					"Compaction already in progress — reusing the running summary instead of starting a second one.",
					"info",
				);
			}
			debugLog(`hook: coalesced into flight ${active.key}`);
			const shared = await awaitFlight(active, event.signal);
			if (event.signal.aborted) return undefined;
			return shared ? { compaction: shared } : undefined;
		}

		// Different preparation (or different kind): serialise behind the current
		// flight so two summarisation calls never run in parallel.
		debugLog(`hook: serialising behind flight ${active.key}`);
		await awaitFlight(active, event.signal);
		if (event.signal.aborted) return undefined;
	}

	// The flight promise always resolves, so coalesced waiters cannot leak an
	// unhandled rejection.
	let resolveFlight!: (result: CompactionResult | undefined) => void;
	const flight: CompactionFlight = {
		key,
		kind,
		startedAt: Date.now(),
		notifiedDuplicate: false,
		ownerSignal: event.signal,
		promise: new Promise<CompactionResult | undefined>((resolve) => {
			resolveFlight = resolve;
		}),
	};
	session.flight = flight;
	debugLog(`flight ${key}/${kind}: created`);
	// The proactive turn gate may be waiting for the summariser call to start.
	settleProactive(session);

	try {
		const result = await deps.compact(
			event.preparation,
			model,
			auth.apiKey,
			sanitizeHeaders(auth.headers),
			event.customInstructions,
			event.signal,
			settings.summaryThinking ?? "off",
			undefined, // streamFn: use the host default
			auth.env,
			undefined, // retry: use the host default policy
			undefined, // callbacks
			false, // replayPrefix: not resolvable from an extension; see README
			settings.summaryMaxTokens,
		);
		resolveFlight(result);
		debugLog(`flight ${key}: resolved`);

		if (event.signal.aborted) return undefined;

		return { compaction: result };
	} catch (error) {
		resolveFlight(undefined);
		const errorClass = classifyCompactionError(error);
		debugLog(`flight ${key}: rejected (${errorClass})`);
		if (event.signal.aborted || errorClass === "abort") return undefined;

		if (errorClass === "capability") {
			// Permanent configuration error, not a transient failure: block the ref
			// for the rest of the session and say exactly what to do about it.
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				const providerName = capabilityProviderName(error) ?? provider;
				ctx.ui.notify(
					`Summariser ${ref} rejected tool messages (400, provider ${providerName}). It cannot summarise this session. Falling back to qi's built-in compaction for the rest of this session. Pick a tool-capable model via /compact-model, or /compact-model host.`,
					"warning",
				);
			}

			// qi's own compactionModel feeds context-overflow recovery in the host.
			// The extension cannot write that setting (ADR-0005), so it can only
			// advise when the configured ref is the one that just failed.
			if (
				hostRef &&
				!session.warnedHostCapability &&
				(session.capabilityBlockedRefs.has(hostRef) || sameModel(hostRef, { provider, modelId }))
			) {
				session.warnedHostCapability = true;
				ctx.ui.notify(
					`qi's built-in compactionModel is ${hostRef}, which rejects tool messages. Context-overflow recovery will keep failing until you change it in qi's settings (Settings -> Compaction model).`,
					"warning",
				);
			}
			return undefined;
		}

		ctx.ui.notify(
			errorClass === "transient"
				? `Compaction summariser ${ref} timed out (${describeError(error)}). qi's built-in compaction will take over. If this repeats, run /compact-model test or pick a faster model.`
				: `Compaction with ${ref} failed: ${describeError(error)}. Falling back to the session model.`,
			"warning",
		);
		return undefined;
	} finally {
		if (session.flight === flight) {
			session.flight = undefined;
			debugLog(`flight ${key}: cleared`);
		}
		settleProactive(session);
	}
}
