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
import { settleProactive } from "./proactive.ts";
import {
	hostChunkBudget,
	isScaleDownStreamingRejection,
	isScaleDownSummariser,
	resolveChunkFloor,
	resolveChunkLadder,
	resolveScaleDownBudget,
	type ScaleDownRoute,
	scaleDownRoute,
	shapeGatewayPreparation,
	shapeScaleDownGatewayModel,
	shapeScaleDownModel,
	unwrapScaleDownSummary,
} from "./providers/scaledown.ts";
import { parseModelRef } from "./resolve.ts";
import {
	createScaleDownDirectStreamFn,
	createScaleDownDirectTransport,
	resolveScaleDownApiKey,
	resolveScaleDownDirectMode,
	resolveScaleDownModelId,
	SCALEDOWN_API_BASE,
} from "./scaledown-direct.ts";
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
				? `ScaleDown summary hit the documented 4000-token output maximum (advertised ${budget} tokens) and is incomplete; it was NOT persisted. No setting can raise this cap: request a higher limit from ScaleDown (neal@scaledown.ai), or pick a model with a larger output budget. Falling back to qi's built-in compaction.`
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
				undefined,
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

	// --- provider adapter (R-SUMMODEL-026..029, R-SUMMODEL-034, ADR-0009/0011/0013) ---
	// ScaleDown accepts only system + plain user messages. Flattening is request
	// formatting, not summarisation logic: the host still performs the call and
	// owns chunking, file-op tracking, and persistence.
	const scaleDown = isScaleDownSummariser({
		id: modelId,
		provider,
		baseUrl: model.baseUrl,
		maxTokens: model.maxTokens,
	});

	// ADR-0013 WP-1: when a ScaleDown key resolves, the direct non-streaming
	// route is preferred over the OpenRouter gateway, even if the effective ref
	// is the gateway model. This is what actually stops the 504. Resolve it
	// before host auth so SCALEDOWN_API_KEY alone is sufficient.
	const directApiKey =
		scaleDown && !blockedAtEntry ? await resolveScaleDownApiKey(ctx.modelRegistry, model) : undefined;
	const directEnabled =
		scaleDown &&
		!blockedAtEntry &&
		resolveScaleDownDirectMode({ id: modelId, provider, baseUrl: model.baseUrl }, directApiKey) === "direct";

	let auth: ResolvedAuth | undefined;
	if (!blockedAtEntry && !directEnabled) {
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

	let callPreparation = event.preparation;
	let callModel = model;
	let callThinking: Parameters<typeof hostCompact>[6] = settings.summaryThinking ?? "off";
	let callSummaryMaxTokens = settings.summaryMaxTokens;
	let scaleDownBudget: number | undefined;
	let scaleDownRouteKind: ScaleDownRoute | undefined;
	let gatewayChunkTokens: number | undefined;
	if (scaleDown && !blockedAtEntry) {
		scaleDownBudget = resolveScaleDownBudget(model);
		scaleDownRouteKind = scaleDownRoute(model);
		callModel = shapeScaleDownModel(model);
		callThinking = "off";
		callSummaryMaxTokens = Math.min(settings.summaryMaxTokens ?? scaleDownBudget, scaleDownBudget);
		if (directEnabled) {
			scaleDownRouteKind = "direct";
			callModel = { ...callModel, baseUrl: `${SCALEDOWN_API_BASE}/v1` };
		}

		// Both routes keep per-message boundaries so the host's chunker and
		// split-and-retry apply (ADR-0011, ADR-0013 WP-2). The direct transport
		// re-joins each chunk into exactly one user message.
		const gateway = shapeGatewayPreparation(event.preparation, model);
		if (gateway.empty) {
			debugLog(`hook: ${ref} flatten produced no messages; abstaining`);
			return undefined;
		}
		callPreparation = gateway.preparation;
		callModel = shapeScaleDownGatewayModel(callModel);
		gatewayChunkTokens = gateway.chunkTokens;
		debugLog(
			`hook: scaledown route=${scaleDownRouteKind} direct=${directEnabled} budget=${scaleDownBudget} messages=${gateway.preparation.messagesToSummarize.length} chunkTokens=${gatewayChunkTokens}`,
		);
	}

	// Span diagnostics (ADR-0011 W-42, ADR-0013 WP-3): the span is not one HTTP
	// request. Name the route and show the host chunk budget so the arithmetic
	// explains how many sequential requests a failure actually involved.
	const spanMessages =
		(event.preparation.messagesToSummarize?.length ?? 0) + (event.preparation.turnPrefixMessages?.length ?? 0);
	const spanTokens = event.preparation.tokensBefore ?? 0;
	const shapedWindow = typeof callModel.contextWindow === "number" ? callModel.contextWindow : 128_000;
	const chunkBudget = scaleDown ? hostChunkBudget(shapedWindow) : undefined;
	const chunkCount = chunkBudget ? Math.max(1, Math.ceil(spanTokens / chunkBudget)) : undefined;
	const routeName = scaleDownRouteKind === "direct" ? "direct api.scaledown.ai" : "gateway openrouter";
	const span: SpanContext = {
		span: `${spanMessages} messages / ${spanTokens} tokens${
			chunkBudget !== undefined
				? ` (host chunk budget ${chunkBudget} at the ${gatewayChunkTokens ?? chunkBudget} target => ~${chunkCount} sequential requests)`
				: ""
		}${scaleDown ? `. Route: ${routeName}` : ""}`,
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
				// compaction the host still wants (R-SUMMODEL-025).
				debugLog(`hook: flight ${active.key} owner aborted; waiter retrying fresh`);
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
		// The direct route cannot work on a streaming host (W-40) unless this
		// extension injects its non-streaming transport. Blocking only happens when
		// the direct adapter is not active, preserving ADR-0011 §2 byte-for-byte.
		if (scaleDown && scaleDownRouteKind === "direct" && !directEnabled) {
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				ctx.ui.notify(
					`ScaleDown's direct API rejects streaming requests, and qi always streams compaction. ${ref} cannot summarise here.${fallbackNote} Set SCALEDOWN_API_KEY and enable the direct adapter (QI_SCALEDOWN_DIRECT), use the OpenRouter route (openrouter/scaledown/summarize), or pick another model.`,
					"warning",
				);
			}
			const recovered = await recoverWithSession();
			debugLog(`flight ${key}: direct-route fallback ${recovered ? "resolved" : "empty"}`);
			return finish(recovered);
		}

		// A ref blocked in an earlier compaction runs the silent session-model
		// fallback; no duplicate banner (R-SUMMODEL-035 AC3).
		if (blockedAtEntry || (!directEnabled && (!auth || !auth.ok))) {
			const recovered = await recoverWithSession();
			debugLog(`flight ${key}: blocked-ref fallback ${recovered ? "resolved" : "empty"}`);
			return finish(recovered);
		}

		const primaryAuth = auth?.ok ? auth : undefined;
		const primaryApiKey = directEnabled ? directApiKey : primaryAuth?.apiKey;
		const primaryHeaders = directEnabled || !primaryAuth ? undefined : sanitizeHeaders(primaryAuth.headers);
		const primaryEnv = directEnabled ? undefined : primaryAuth?.env;
		const directStream = directEnabled
			? createScaleDownDirectStreamFn(createScaleDownDirectTransport({ apiKey: directApiKey as string }), {
					modelId: resolveScaleDownModelId(),
				})
			: undefined;

		// ADR-0013 WP-4: shrink per-request work after a gateway/ScaleDown
		// timeout. Pure helper, bounded to three rungs; non-transient errors stop
		// it immediately so warnings are never multiplied.
		const ladder =
			scaleDown && gatewayChunkTokens !== undefined
				? resolveChunkLadder(gatewayChunkTokens, resolveChunkFloor())
				: [gatewayChunkTokens ?? 0];
		const attempts: { chunkTokens: number; error?: string; latencyMs: number }[] = [];
		let result: CompactionResult | undefined;
		let hardError: unknown;
		let rateLimitRetried = false;
		for (let index = 0; index < ladder.length; index += 1) {
			if (event.signal.aborted) return finish(cancel("abort before summariser attempt"));
			const rung = ladder[index] as number;
			const attemptPrep =
				scaleDown && rung > 0
					? shapeGatewayPreparation(event.preparation, model, String(rung)).preparation
					: callPreparation;
			const attemptModel = scaleDown && rung > 0 ? shapeScaleDownGatewayModel(callModel, String(rung)) : callModel;
			const startedAt = Date.now();
			try {
				result = await deps.compact(
					attemptPrep,
					attemptModel,
					primaryApiKey,
					primaryHeaders,
					event.customInstructions,
					event.signal,
					callThinking,
					directStream as Parameters<typeof hostCompact>[7],
					primaryEnv,
					undefined, // retry: use the host default policy
					undefined, // callbacks
					false, // replayPrefix: not resolvable from an extension; see README
					callSummaryMaxTokens,
				);
				attempts.push({ chunkTokens: rung, latencyMs: Date.now() - startedAt });
				break;
			} catch (error) {
				const latencyMs = Date.now() - startedAt;
				const errorClass = classifyCompactionError(error);
				if (event.signal.aborted || errorClass === "abort" || isAbortError(error)) {
					return finish(cancel("adapter call rejected as an abort"));
				}
				const message = describeError(error);
				const rateLimited = /\b429\b|rate limit/i.test(message);
				if (rateLimited && !directEnabled && !rateLimitRetried) {
					// One retry at the SAME rung, then move on (WP-4).
					rateLimitRetried = true;
					attempts.push({ chunkTokens: rung, error: message, latencyMs });
					index -= 1;
					continue;
				}
				if (errorClass === "transient" || rateLimited) {
					attempts.push({ chunkTokens: rung, error: message, latencyMs });
					rateLimitRetried = false;
					debugLog(`flight ${key}: attempt ${rung} failed transiently (${message})`);
					continue;
				}
				hardError = error;
				break;
			}
		}

		if (hardError !== undefined) throw hardError;

		if (result === undefined) {
			// Ladder exhausted: one merged warning naming every attempt and the
			// route, then the unchanged session-model fallback (ADR-0011 §3).
			const targets = attempts.map((attempt) => attempt.chunkTokens).join(" -> ");
			const latencies = attempts.map((attempt) => `${attempt.latencyMs}ms`).join(", ");
			const lastError = attempts[attempts.length - 1]?.error ?? "unknown error";
			ctx.ui.notify(
				`Compaction summariser ${ref} timed out after ${attempts.length} attempt${
					attempts.length === 1 ? "" : "s"
				} (chunk targets ${targets}; latencies ${latencies}; last error: ${lastError}). The failed span covered ${span.span}.${span.recovery}${fallbackNote}`,
				"warning",
			);
			const recovered = await recoverWithSession();
			debugLog(`flight ${key}: ladder exhausted; session fallback ${recovered ? "resolved" : "empty"}`);
			return finish(recovered);
		}

		// Aborts are silent (R-SUMMODEL-009): do not validate or warn for a
		// superseded compaction whose result will be discarded below.
		const accepted =
			scaleDown && !event.signal.aborted && scaleDownBudget !== undefined && scaleDownRouteKind !== undefined
				? acceptScaleDownResult(result, ctx, ref, scaleDownRouteKind, scaleDownBudget, span)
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

		// Defensive: if the direct adapter was NOT active, a streaming rejection
		// still means this ref cannot run on the host's streaming path.
		if (
			!directEnabled &&
			scaleDownRouteKind === "direct" &&
			(isScaleDownStreamingRejection(error) || /400/.test(errorMessage))
		) {
			session.capabilityBlockedRefs.add(ref);
			if (!session.warnedCapability) {
				session.warnedCapability = true;
				ctx.ui.notify(
					`ScaleDown's direct API rejects streaming requests, and qi always streams compaction. ${ref} cannot summarise here.${fallbackNote} Set SCALEDOWN_API_KEY and enable the direct adapter (QI_SCALEDOWN_DIRECT), use the OpenRouter route (openrouter/scaledown/summarize), or pick another model.`,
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

		if (errorClass === "length" && scaleDown) {
			// ADR-0013 WP-3.3 / X3: ScaleDown's 4000-token output cap is a hard
			// maximum; no extension setting can raise it.
			ctx.ui.notify(
				`ScaleDown summary hit the documented 4000-token output maximum (advertised ${scaleDownBudget ?? 4000} tokens), so it was NOT persisted. No setting can raise this cap: request a higher limit from ScaleDown (neal@scaledown.ai), or pick a model with a larger output budget.${fallbackNote}`,
				"warning",
			);
			return finish(await recoverWithSession());
		}

		ctx.ui.notify(
			errorClass === "transient"
				? `Compaction summariser ${ref} timed out (${describeError(error)}). If this repeats, run /compact-model test or pick a faster model. The failed span covered ${span.span}.${span.recovery}${fallbackNote}`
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
