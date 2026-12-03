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
import { debugLog } from "./debug.ts";
import { planSummariser, type SummariserPlan, sameModel } from "./effective.ts";
import { capabilityProviderName, classifyCompactionError } from "./errors.ts";
import { readHostCompactionModel } from "./host-setting.ts";
import { awaitFlight, type CompactionFlight, dropDeadFlight, flightKey, flightKind } from "./inflight.ts";
import { settleProactive } from "./proactive.ts";
import {
	flattenMessagesForGateway,
	flattenTranscript,
	isScaleDownStreamingRejection,
	isScaleDownSummariser,
	resolveGatewayChunkWindow,
	resolveScaleDownBudget,
	type ScaleDownRoute,
	scaleDownRoute,
	shapeGatewayModel,
	shapePreparationForGateway,
	shapePreparationForPlainText,
	shapeScaleDownModel,
	unwrapScaleDownSummary,
} from "./providers/scaledown.ts";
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

/**
 * Validate and unwrap one ScaleDown result (R-SUMMODEL-027/028, ADR-0009).
 * Fails closed: a malformed or inner-length result is never returned to the
 * host, so R-SUMMODEL-007 holds even when the outer finish reason is "stop".
 */
interface SpanContext {
	span: string;
	recovery: string;
}

function acceptScaleDownResult(
	result: CompactionResult,
	ctx: ExtensionContext,
	ref: string,
	route: ScaleDownRoute,
	budget: number,
	span?: SpanContext,
): CompactionResult | undefined {
	const unwrapped = unwrapScaleDownSummary(result.summary, { allowPlainText: route === "gateway" });
	if (!unwrapped.ok) {
		ctx.ui.notify(
			`ScaleDown summariser ${ref} returned a response the adapter could not read (${unwrapped.reason}). Falling back to qi's built-in compaction.`,
			"warning",
		);
		return undefined;
	}
	if (unwrapped.truncated) {
		const base =
			route === "direct"
				? `ScaleDown summary hit the 1000-token direct-API cap and is incomplete; it was NOT persisted. Falling back to qi's built-in compaction. A higher limit is available from ScaleDown (neal@scaledown.ai), or select the OpenRouter route via /compact-model.`
				: `ScaleDown summary hit this route's output cap (advertised ${budget} tokens; the upstream may cap lower) and is incomplete; it was NOT persisted. Falling back to qi's built-in compaction.`;
		const warning = span ? `${base} The failed request covered ${span.span}.${span.recovery}` : base;
		ctx.ui.notify(warning, "warning");
		return undefined;
	}
	debugLog(`scaledown ${route}: unwrapped summary (${unwrapped.summary.length} chars)`);
	return { ...result, summary: unwrapped.summary };
}

function warnOverrideOnce(
	session: SummariserSession,
	ctx: ExtensionContext,
	plan: Extract<SummariserPlan, { kind: "use" }>,
): void {
	if (session.warnedOverride) return;
	session.warnedOverride = true;
	const origin =
		plan.source === "fallback"
			? "this session only (the qi settings write failed)"
			: plan.source === "env"
				? "from QI_COMPACT_MODEL"
				: "from the extension's adapter path";
	ctx.ui.notify(
		`Summarising with ${plan.provider}/${plan.modelId} (${origin}); qi's compaction model "${plan.hostRef}" is overridden. Run /compact-model host to clear it.`,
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
		plan = planSummariser({
			registry: ctx.modelRegistry,
			session,
			hostRef: readHostCompactionModel(ctx),
		});

		if (plan.kind === "abstain") {
			// Everything non-adapter is host-owned; stay silent and let qi act. The
			// one exception is a host ref already known to reject tool messages:
			// qi's overflow recovery will keep failing, so advise once (R-SUMMODEL-024).
			if (plan.hostRef && !session.warnedHostCapability && session.capabilityBlockedRefs.has(plan.hostRef)) {
				session.warnedHostCapability = true;
				ctx.ui.notify(
					`qi's compaction model is ${plan.hostRef}, which rejects tool messages. Context-overflow recovery will keep failing until you change it: /compact-model <ref>, or qi's Settings -> Compaction model.`,
					"warning",
				);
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

	// --- provider adapter (R-SUMMODEL-026..029, ADR-0009) ---
	// ScaleDown accepts only system + one user message. Flattening is request
	// formatting, not summarisation logic: the host still performs the call and
	// owns file-op tracking and persistence.
	const scaleDown = isScaleDownSummariser({
		id: modelId,
		provider,
		baseUrl: model.baseUrl,
		maxTokens: model.maxTokens,
	});
	let callPreparation = event.preparation;
	let callModel = model;
	let callThinking: Parameters<typeof hostCompact>[6] = settings.summaryThinking ?? "off";
	let callSummaryMaxTokens = settings.summaryMaxTokens;
	let scaleDownBudget: number | undefined;
	let scaleDownRouteKind: ScaleDownRoute | undefined;
	let gatewayChunkWindow: number | undefined;
	if (scaleDown) {
		scaleDownBudget = resolveScaleDownBudget(model);
		scaleDownRouteKind = scaleDownRoute(model);
		callModel = shapeScaleDownModel(model);
		callThinking = "off";
		callSummaryMaxTokens = Math.min(settings.summaryMaxTokens ?? scaleDownBudget, scaleDownBudget);
		if (scaleDownRouteKind === "gateway") {
			// Gateway responses are plain text (W-39), so the host's chunker and
			// outer truncation guard are enough: keep message boundaries and let
			// qi map-reduce large spans instead of sending one giant request.
			const gatewayHistory = flattenMessagesForGateway(event.preparation.messagesToSummarize);
			const gatewayPrefix = flattenMessagesForGateway(event.preparation.turnPrefixMessages);
			if (gatewayHistory.length === 0 && gatewayPrefix.length === 0) {
				debugLog(`hook: ${ref} gateway flatten produced no messages; abstaining`);
				return undefined;
			}
			callPreparation = shapePreparationForGateway(event.preparation, gatewayHistory, gatewayPrefix);
			callModel = shapeGatewayModel(callModel);
			gatewayChunkWindow = resolveGatewayChunkWindow(model);
			debugLog(
				`hook: scaledown route=gateway budget=${scaleDownBudget} messages=${gatewayHistory.length} chunkWindow=${gatewayChunkWindow}`,
			);
		} else {
			const flattened = flattenTranscript([
				...event.preparation.messagesToSummarize,
				...event.preparation.turnPrefixMessages,
			]);
			if (flattened.trim().length === 0) {
				debugLog(`hook: ${ref} flatten produced no text; abstaining`);
				return undefined;
			}
			callPreparation = shapePreparationForPlainText(event.preparation, flattened);
			debugLog(`hook: scaledown route=direct budget=${scaleDownBudget}`);
		}
	}

	// Span diagnostics (ADR-0009 addendum 2, W-42): tell the user how large the
	// failed request was, why the gateway chunks it, and how to unstick a session
	// that has never persisted a summary (failed compactions never shrink the span).
	const spanMessages =
		(event.preparation.messagesToSummarize?.length ?? 0) + (event.preparation.turnPrefixMessages?.length ?? 0);
	const span: SpanContext = {
		span: `${spanMessages} messages / ${event.preparation.tokensBefore ?? 0} tokens${
			gatewayChunkWindow !== undefined ? `, gateway chunks at ${gatewayChunkWindow} tokens` : ""
		}`,
		recovery: event.preparation.previousSummary
			? ""
			: " This session has no persisted summary yet, so the span cannot shrink until one compaction succeeds: run /compact once with a large-context non-ScaleDown model, then switch back to ScaleDown.",
	};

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
			callPreparation,
			callModel,
			auth.apiKey,
			sanitizeHeaders(auth.headers),
			event.customInstructions,
			event.signal,
			callThinking,
			undefined, // streamFn: use the host default
			auth.env,
			undefined, // retry: use the host default policy
			undefined, // callbacks
			false, // replayPrefix: not resolvable from an extension; see README
			callSummaryMaxTokens,
		);
		// Aborts are silent (R-SUMMODEL-009): do not validate or warn for a
		// superseded compaction whose result will be discarded below.
		const accepted =
			scaleDown && !event.signal.aborted && scaleDownBudget !== undefined && scaleDownRouteKind !== undefined
				? acceptScaleDownResult(result, ctx, ref, scaleDownRouteKind, scaleDownBudget, span)
				: result;
		resolveFlight(accepted);
		debugLog(`flight ${key}: resolved`);

		if (event.signal.aborted) return undefined;
		if (!accepted) return undefined;

		return { compaction: accepted };
	} catch (error) {
		resolveFlight(undefined);
		const errorClass = classifyCompactionError(error);
		debugLog(`flight ${key}: rejected (${errorClass})`);
		if (event.signal.aborted || errorClass === "abort") return undefined;

		// qi's compact() always streams (completeSimple streams internally), but
		// ScaleDown's direct API rejects `stream: true` with a 400. The host
		// surfaces that as "400 status code (no body)", so classify by route and
		// class, then send the user to the working gateway route once.
		const errorMessage = error instanceof Error ? error.message : String(error);
		if (scaleDownRouteKind === "direct" && (isScaleDownStreamingRejection(error) || /400/.test(errorMessage))) {
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				ctx.ui.notify(
					`ScaleDown's direct API rejects streaming requests, and qi always streams compaction. ${ref} cannot summarise here. Use the OpenRouter route (openrouter/scaledown/summarize) or another model; falling back to qi's built-in compaction.`,
					"warning",
				);
			}
			return undefined;
		}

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
			// ADR-0010 lets /compact-model write this key, but the extension must
			// not silently rewrite a host-owned overflow-recovery choice; advise.
			if (
				hostRef &&
				!session.warnedHostCapability &&
				(session.capabilityBlockedRefs.has(hostRef) || sameModel(hostRef, { provider, modelId }))
			) {
				session.warnedHostCapability = true;
				ctx.ui.notify(
					`qi's compaction model is ${hostRef}, which rejects tool messages. Context-overflow recovery will keep failing until you change it: /compact-model <ref>, or qi's Settings -> Compaction model.`,
					"warning",
				);
			}
			return undefined;
		}

		if (errorClass === "billing") {
			ctx.ui.notify(
				`Compaction summariser ${ref} has insufficient credits (${describeError(error)}). Falling back to qi's built-in compaction; top up the account or pick another model.`,
				"warning",
			);
			return undefined;
		}

		if (errorClass === "request") {
			ctx.ui.notify(
				`Compaction summariser ${ref} rejected the request as malformed (${describeError(error)}). This indicates an adapter or provider compatibility problem; falling back to qi's built-in compaction.`,
				"warning",
			);
			return undefined;
		}

		ctx.ui.notify(
			errorClass === "transient"
				? `Compaction summariser ${ref} timed out (${describeError(error)}). qi's built-in compaction will take over. If this repeats, run /compact-model test or pick a faster model. The failed request covered ${span.span}.${span.recovery}`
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
