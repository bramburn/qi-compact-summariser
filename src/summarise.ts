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

import type { Api, Model, ProviderHeaders } from "@bramburn/qi-ai";
import {
	type CompactionResult,
	type ExtensionContext,
	compact as hostCompact,
	type ModelRegistry,
	type SessionBeforeCompactEvent,
} from "@bramburn/qi-coding-agent";
import { debugLog } from "./debug.ts";
import { planSummariser, type SummariserPlan, sameModel } from "./effective.ts";
import { capabilityProviderName, classifyCompactionError, isAbortError } from "./errors.ts";
import { readHostCompactionModel } from "./host-setting.ts";
import { awaitFlightOutcome, type CompactionFlight, dropDeadFlight, flightKey, flightKind } from "./inflight.ts";
import { SUPERSEDE_COOLDOWN_MS, settleProactive } from "./proactive.ts";
import {
	flattenTranscript,
	isScaleDownStreamingRejection,
	isScaleDownSummariser,
	resolveScaleDownBudget,
	SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS,
	type ScaleDownRoute,
	scaleDownRoute,
	shapeGatewayPreparation,
	shapePreparationForPlainText,
	shapeScaleDownGatewayModel,
	shapeScaleDownModel,
	unwrapScaleDownSummary,
} from "./providers/scaledown.ts";
import { parseModelRef } from "./resolve.ts";
import { readHostRetryPolicy } from "./retry-policy.ts";
import { streamScaleDownDirect } from "./scaledown-stream.ts";
import type { SummariserSession } from "./session.ts";
import { loadSummariserSettings, type SummariserSettings } from "./settings.ts";

export interface SummariserDeps {
	compact: typeof hostCompact;
}

/** Shape the host accepts from a `session_before_compact` handler. */
export interface CompactHookResult {
	compaction?: CompactionResult;
	/**
	 * Terminate the host run instead of abstaining. qi maps this to
	 * `Error("Compaction cancelled")`, which its catch classifies as an abort and
	 * reports silently (`aborted: true, errorMessage: undefined`).
	 */
	cancel?: boolean;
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
	directAdapted = false,
): CompactionResult | undefined {
	const unwrapped = unwrapScaleDownSummary(result.summary, {
		allowPlainText: route === "gateway" || directAdapted,
	});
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
				? `ScaleDown summary hit the ${SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS}-token direct-API cap and is incomplete; it was NOT persisted. Falling back to qi's built-in compaction. A higher limit is available from ScaleDown (neal@scaledown.ai), or select the OpenRouter route via /compact-model.`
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

function findRefModel(registry: ModelRegistry, ref: string): Model<Api> | undefined {
	const parsed = parseModelRef(ref);
	if (!parsed) return undefined;
	return parsed.provider
		? registry.find(parsed.provider, parsed.modelId)
		: registry.getAll().find((model) => model.id === parsed.modelId);
}

/** Wording of the single supersede notice (ADR-0014). */
export const SUPERSEDE_NOTICE =
	"Previous background summary was superseded by a newer compaction request; re-summarising.";

/**
 * Record that the host discarded one of our live summariser flights in favour
 * of a newer compaction request (ADR-0014, R-SUMMODEL-038).
 *
 * The cooldown always starts; the info notice is emitted once per burst so a
 * supersede reads as one event instead of a failure. A user-initiated abort is
 * silent and must never reach this helper (R-SUMMODEL-009/036).
 */
function recordSupersede(session: SummariserSession, ctx: ExtensionContext, now: number = Date.now()): void {
	session.lastSupersedeAt = now;
	const lastNotice = session.supersedeNotifiedAt;
	if (lastNotice !== undefined && now - lastNotice < SUPERSEDE_COOLDOWN_MS) return;
	session.supersedeNotifiedAt = now;
	ctx.ui.notify(SUPERSEDE_NOTICE, "info");
}

export interface SessionFallbackInput {
	ctxModel: Model<Api> | undefined;
	failedRef: string;
	hostRef: string | undefined;
	registry: ModelRegistry;
	capabilityBlockedRefs: ReadonlySet<string>;
}

/**
 * Whether a failed/blocked adapter ref must be retried with the session model
 * (R-SUMMODEL-035, ADR-0011). Only when qi's own `compactionModel` cannot run
 * the built-in path itself: it is ScaleDown (needs the adapter) or already
 * capability-blocked. Otherwise returning `undefined` is the correct fallback.
 */
export function shouldFallbackToSessionModel(input: SessionFallbackInput): boolean {
	const { ctxModel, failedRef, hostRef, registry, capabilityBlockedRefs } = input;
	if (!ctxModel || !hostRef) return false;
	const hostModel = findRefModel(registry, hostRef);
	// An unregistered ref can still name ScaleDown (e.g. a provider removed from
	// models.json); its built-in path would be the same streaming request.
	const hostIsScaleDown = hostModel ? isScaleDownSummariser(hostModel) : /scaledown/i.test(hostRef);
	const hostCannotRunBuiltIn =
		capabilityBlockedRefs.has(hostRef) ||
		hostIsScaleDown ||
		(hostModel !== undefined && capabilityBlockedRefs.has(`${hostModel.provider}/${hostModel.id}`));
	if (!hostCannotRunBuiltIn) return false;
	if (sameModel(failedRef, { provider: ctxModel.provider, modelId: ctxModel.id })) return false;
	if (sameModel(hostRef, { provider: ctxModel.provider, modelId: ctxModel.id })) return false;
	if (isScaleDownSummariser(ctxModel)) return false;
	if (capabilityBlockedRefs.has(`${ctxModel.provider}/${ctxModel.id}`)) return false;
	return true;
}

export async function handleSessionBeforeCompact(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	session: SummariserSession,
	deps: SummariserDeps = { compact: hostCompact },
): Promise<CompactHookResult | undefined> {
	if (event.signal.aborted) {
		debugLog("abort: entry signal already aborted; cancelling host run");
		return { cancel: true };
	}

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

	// With no host setting, selecting the session model is a no-op; let the host
	// do exactly what it would have done without this extension installed. With a
	// host setting, the extension selection still has to override it.
	if (!plan.hostRef && ctx.model && ctx.model.provider === provider && ctx.model.id === modelId) {
		return undefined;
	}

	if (plan.overridesHost) warnOverrideOnce(session, ctx, plan);

	const settings: SummariserSettings = await loadSummariserSettings(ctx.cwd).catch(() => ({}));
	// qi's own retry/backoff policy. `undefined` would disable host retries in
	// `retryAssistantCall`, turning a transient 429/5xx into an instant fallback
	// (W-47); the extension only supplies the policy, the host still retries.
	const retryPolicy = readHostRetryPolicy(ctx);
	if (event.signal.aborted) {
		debugLog("abort: event signal fired while loading settings; cancelling host run");
		return { cancel: true };
	}

	// --- session-model fallback (R-SUMMODEL-035, ADR-0011) ---
	// After ADR-0010, returning `undefined` hands the request back to qi's
	// `compactionModel`, which IS this adapter model (or a blocked ref), called
	// without the adapter. When that is the case, recover with the session model
	// inside the flight instead.
	const sessionModel = ctx.model;
	const sessionRef = sessionModel ? `${sessionModel.provider}/${sessionModel.id}` : undefined;
	const canFallback = shouldFallbackToSessionModel({
		ctxModel: sessionModel,
		failedRef: ref,
		hostRef,
		registry: ctx.modelRegistry,
		capabilityBlockedRefs: session.capabilityBlockedRefs,
	});
	const fallbackNote =
		canFallback && sessionRef
			? ` Falling back to session model ${sessionRef} for this compaction.`
			: " Falling back to qi's built-in compaction.";

	const recoverWithSession = async (): Promise<CompactHookResult | undefined> => {
		if (event.signal.aborted) {
			debugLog("abort: session-model fallback skipped (dead signal); cancelling host run");
			return { cancel: true };
		}
		if (!canFallback || !sessionModel) return undefined;
		let fallbackAuth: ResolvedAuth;
		try {
			fallbackAuth = await ctx.modelRegistry.getApiKeyAndHeaders(sessionModel);
		} catch (error) {
			if (event.signal.aborted || isAbortError(error)) {
				debugLog("abort: session-model fallback auth cancelled; cancelling host run");
				return { cancel: true };
			}
			debugLog(`hook: session-model fallback auth failed (${describeError(error)})`);
			return undefined;
		}
		if (event.signal.aborted) {
			debugLog("abort: session-model fallback abandoned before call; cancelling host run");
			return { cancel: true };
		}
		if (!fallbackAuth.ok) return undefined;
		try {
			const result = await deps.compact(
				event.preparation,
				sessionModel,
				fallbackAuth.apiKey,
				sanitizeHeaders(fallbackAuth.headers),
				event.customInstructions,
				event.signal,
				settings.summaryThinking ?? "off",
				undefined,
				fallbackAuth.env,
				retryPolicy,
				undefined,
				false,
				settings.summaryMaxTokens,
			);
			if (event.signal.aborted) {
				debugLog("abort: session-model fallback finished after abort; cancelling host run");
				return { cancel: true };
			}
			debugLog(`hook: session-model fallback succeeded with ${sessionRef}`);
			return result ? { compaction: result } : undefined;
		} catch (error) {
			if (event.signal.aborted || isAbortError(error) || classifyCompactionError(error) === "abort") {
				debugLog("abort: session-model fallback cancelled; cancelling host run");
				return { cancel: true };
			}
			debugLog(`hook: session-model fallback failed (${describeError(error)})`);
			return undefined;
		}
	};

	// Capability abstention (R-SUMMODEL-024): a summariser that already rejected
	// tool messages can never summarise this session. Later compactions still run
	// the session-model fallback silently, because qi would otherwise call the
	// same blocked ref (R-SUMMODEL-035).
	const blockedAtEntry = session.capabilityBlockedRefs.has(ref);
	if (blockedAtEntry) debugLog(`hook: ${ref} is capability-blocked; session-model fallback only`);

	let auth: ResolvedAuth | undefined;
	if (!blockedAtEntry) {
		try {
			auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
		} catch (error) {
			ctx.ui.notify(
				`Could not resolve auth for compaction summariser ${ref}: ${describeError(error)}. Using the session model.`,
				"warning",
			);
			return recoverWithSession();
		}
		if (!auth.ok) {
			ctx.ui.notify(
				`Could not resolve auth for compaction summariser ${ref}: ${auth.error}. Using the session model.`,
				"warning",
			);
			return recoverWithSession();
		}
	}

	// --- provider adapter (R-SUMMODEL-026..029, R-SUMMODEL-034, ADR-0009/0011) ---
	// ScaleDown accepts only system + plain user messages. Flattening is request
	// formatting, not summarisation logic: the host still performs the call and
	// owns chunking, file-op tracking, and persistence.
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
	let scaleDownChunkTokens: number | undefined;
	let directAdapted = false;
	if (scaleDown && !blockedAtEntry) {
		scaleDownBudget = resolveScaleDownBudget(model);
		scaleDownRouteKind = scaleDownRoute(model);
		callModel = shapeScaleDownModel(model);
		callThinking = "off";
		callSummaryMaxTokens = Math.min(settings.summaryMaxTokens ?? scaleDownBudget, scaleDownBudget);
		directAdapted = scaleDownRouteKind === "direct" && session.scaledownTransportProviders.has(provider);
		if (scaleDownRouteKind === "gateway" || directAdapted) {
			// Gateway responses are plain text (W-39), and the adapted direct
			// transport unwraps each chunk envelope and maps inner length to
			// stopReason="length" (ADR-0013 addendum). Keep message boundaries,
			// segment oversized messages, and let qi sequentially fold ~48k-token
			// chunks instead of sending one giant request (ADR-0011).
			const chunked = shapeGatewayPreparation(event.preparation, model);
			if (chunked.empty) {
				debugLog(`hook: ${ref} ${scaleDownRouteKind} flatten produced no messages; abstaining`);
				return undefined;
			}
			callPreparation = chunked.preparation;
			callModel = shapeScaleDownGatewayModel(callModel);
			scaleDownChunkTokens = chunked.chunkTokens;
			debugLog(
				`hook: scaledown route=${scaleDownRouteKind} budget=${scaleDownBudget} messages=${chunked.preparation.messagesToSummarize.length} chunkTokens=${scaleDownChunkTokens}`,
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

	// Span diagnostics (ADR-0011, W-42): tell the user how large the failed
	// request was, why ScaleDown chunks it, and how to unstick a session that
	// has never persisted a summary (failed compactions never shrink the span).
	const spanMessages =
		(event.preparation.messagesToSummarize?.length ?? 0) + (event.preparation.turnPrefixMessages?.length ?? 0);
	const span: SpanContext = {
		span: `${spanMessages} messages / ${event.preparation.tokensBefore ?? 0} tokens${
			scaleDownChunkTokens !== undefined ? `, ${scaleDownRouteKind} chunks at ${scaleDownChunkTokens} tokens` : ""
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
			if (event.signal.aborted) {
				debugLog("abort: event signal fired while dropping dead flight; cancelling host run");
				return { cancel: true };
			}
			continue;
		}

		// Coalesce only genuinely identical work. The `"default"` fallback key and
		// a differing kind both serialise: reusing the wrong result is worse than
		// waiting for a second call (R-SUMMODEL-025).
		if (active.key === key && key !== "default" && active.kind === kind) {
			// Duplicate of the running compaction: reuse its result, never issue a
			// second summarisation call.
			if (event.signal.aborted) {
				debugLog("abort: duplicate signal already aborted; cancelling host run");
				return { cancel: true };
			}
			if (!active.notifiedDuplicate) {
				active.notifiedDuplicate = true;
				ctx.ui.notify(
					"Compaction already in progress — reusing the running summary instead of starting a second one.",
					"info",
				);
			}
			debugLog(`hook: coalesced into flight ${active.key}`);
			const outcome = await awaitFlightOutcome(active, event.signal);
			if (event.signal.aborted) {
				debugLog("abort: duplicate signal fired while awaiting flight; cancelling host run");
				return { cancel: true };
			}
			if (outcome.status === "resolved") {
				return outcome.result ? { compaction: outcome.result } : undefined;
			}
			if (outcome.status === "aborted") {
				// The owner died, but this waiter's signal is still live: drop the
				// dead flight and issue a fresh call rather than cancelling a
				// compaction the host still wants (R-SUMMODEL-025). This is a
				// supersede — the host discarded work in progress because a newer
				// request arrived — so start the proactive cooldown and say so once
				// (R-SUMMODEL-038, ADR-0014).
				debugLog(`hook: flight ${active.key} owner aborted; waiter retrying fresh`);
				recordSupersede(session, ctx);
				await dropDeadFlight(session);
				continue;
			}
			// The owner failed; leave the caller to the host's own fallback, as
			// before. A failure is not this waiter's cancellation.
			return undefined;
		}

		// Different preparation (or different kind): serialise behind the current
		// flight so two summarisation calls never run in parallel.
		debugLog(`hook: serialising behind flight ${active.key}`);
		await awaitFlightOutcome(active, event.signal);
		if (event.signal.aborted) {
			debugLog("abort: waiting event signal fired while serialising; cancelling host run");
			return { cancel: true };
		}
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

	const finish = (outcome: CompactHookResult | undefined): CompactHookResult | undefined => {
		resolveFlight(outcome?.compaction);
		return outcome;
	};
	const cancel = (reason: string): CompactHookResult => {
		debugLog(`abort: ${reason}; cancelling host run`);
		resolveFlight(undefined);
		return { cancel: true };
	};

	try {
		// Direct route without an ADR-0013 transport: it cannot work on a
		// streaming host (W-40). Block it and recover without a doomed request.
		if (scaleDown && scaleDownRouteKind === "direct" && !directAdapted) {
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				ctx.ui.notify(
					`ScaleDown's direct API rejects streaming requests, and qi always streams compaction. ${ref} cannot summarise here.${fallbackNote} Use the OpenRouter route (openrouter/scaledown/summarize) or another model.`,
					"warning",
				);
			}
			const recovered = await recoverWithSession();
			debugLog(`flight ${key}: direct-route fallback ${recovered ? "resolved" : "empty"}`);
			return finish(recovered);
		}

		// A ref blocked in an earlier compaction runs the silent session-model
		// fallback; no duplicate banner (R-SUMMODEL-035 AC3).
		if (blockedAtEntry || !auth || !auth.ok) {
			const recovered = await recoverWithSession();
			debugLog(`flight ${key}: blocked-ref fallback ${recovered ? "resolved" : "empty"}`);
			return finish(recovered);
		}

		const primaryAuth = auth;
		const result = await deps.compact(
			callPreparation,
			callModel,
			primaryAuth.apiKey,
			sanitizeHeaders(primaryAuth.headers),
			event.customInstructions,
			event.signal,
			callThinking,
			directAdapted ? streamScaleDownDirect : undefined,
			primaryAuth.env,
			retryPolicy, // qi's settings.retry policy; undefined disables host retries
			undefined, // callbacks
			false, // replayPrefix: not resolvable from an extension; see README
			callSummaryMaxTokens,
		);
		// Aborts are silent (R-SUMMODEL-009): do not validate or warn for a
		// superseded compaction whose result will be discarded below.
		const accepted =
			scaleDown && !event.signal.aborted && scaleDownBudget !== undefined && scaleDownRouteKind !== undefined
				? acceptScaleDownResult(result, ctx, ref, scaleDownRouteKind, scaleDownBudget, span, directAdapted)
				: result;
		debugLog(`flight ${key}: resolved`);

		if (event.signal.aborted) return finish(cancel("adapter call resolved after abort"));
		if (!accepted) return finish(await recoverWithSession());

		return finish({ compaction: accepted });
	} catch (error) {
		const errorClass = classifyCompactionError(error);
		debugLog(`flight ${key}: rejected (${errorClass})`);
		if (event.signal.aborted || errorClass === "abort" || isAbortError(error)) {
			return finish(cancel("adapter call rejected as an abort"));
		}

		const errorMessage = error instanceof Error ? error.message : String(error);

		// Defensive: the direct route is normally intercepted before the call. If a
		// streaming rejection still surfaces, block the ref and recover.
		if (scaleDownRouteKind === "direct" && (isScaleDownStreamingRejection(error) || /400/.test(errorMessage))) {
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				ctx.ui.notify(
					directAdapted
						? `The non-streaming transport for ${ref} was bypassed and ScaleDown rejected the streaming request (${errorMessage}). Re-select the model with /compact-model to re-register the transport.${fallbackNote}`
						: `ScaleDown's direct API rejects streaming requests, and qi always streams compaction. ${ref} cannot summarise here.${fallbackNote} Use the OpenRouter route (openrouter/scaledown/summarize) or another model.`,
					"warning",
				);
			}
			return finish(await recoverWithSession());
		}

		if (errorClass === "capability") {
			// Permanent configuration error, not a transient failure: block the ref
			// for the rest of the session and say exactly what to do about it.
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				const providerName = capabilityProviderName(error) ?? provider;
				ctx.ui.notify(
					`Summariser ${ref} rejected tool messages (400, provider ${providerName}). It cannot summarise this session.${fallbackNote} Pick a tool-capable model via /compact-model, or /compact-model host.`,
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
					`qi's compaction model is ${hostRef}, which rejects tool messages. Context-overflow recovery now uses the session model instead; change it with /compact-model <ref> or qi's Settings -> Compaction model.`,
					"warning",
				);
			}
			return finish(await recoverWithSession());
		}

		if (errorClass === "billing") {
			ctx.ui.notify(
				`Compaction summariser ${ref} has insufficient credits (${describeError(error)}).${fallbackNote} Top up the account or pick another model.`,
				"warning",
			);
			return finish(await recoverWithSession());
		}

		if (errorClass === "request") {
			ctx.ui.notify(
				`Compaction summariser ${ref} rejected the request as malformed (${describeError(error)}). This indicates an adapter or provider compatibility problem.${fallbackNote}`,
				"warning",
			);
			return finish(await recoverWithSession());
		}

		if (errorClass === "rate_limit") {
			ctx.ui.notify(
				`Compaction summariser ${ref} was rate-limited (${describeError(error)}). qi's retries did not get through the provider's queue.${fallbackNote} If this repeats, select the OpenRouter route (/compact-model openrouter/scaledown/summarize) or another model.`,
				"warning",
			);
			return finish(await recoverWithSession());
		}

		if (errorClass === "length") {
			ctx.ui.notify(
				`Compaction with ${ref} failed: ${describeError(error)}. The failed request covered ${span.span}.${span.recovery}${fallbackNote}`,
				"warning",
			);
			return finish(await recoverWithSession());
		}

		ctx.ui.notify(
			errorClass === "transient"
				? `Compaction summariser ${ref} timed out (${describeError(error)}). If this repeats, run /compact-model test or pick a faster model. The failed request covered ${span.span}.${span.recovery}${fallbackNote}`
				: `Compaction with ${ref} failed: ${describeError(error)}.${fallbackNote}`,
			"warning",
		);
		return finish(await recoverWithSession());
	} finally {
		if (session.flight === flight) {
			session.flight = undefined;
			debugLog(`flight ${key}: cleared`);
		}
		settleProactive(session);
	}
}
