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
import { loadSelection } from "./config.ts";
import { COMPACT_MODEL_ENV, findModel, refToString } from "./resolve.ts";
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

interface ResolvedSummariser {
	model: Model<Api>;
	source: string;
	ref: string;
}

/**
 * Resolve the effective summariser model. Order: session override, then
 * `QI_COMPACT_MODEL`, then the persisted state file.
 */
export async function resolveSummariserModel(
	ctx: ExtensionContext,
	session: SummariserSession,
): Promise<ResolvedSummariser | undefined> {
	const loaded = await loadSelection();

	if (session.selection) {
		const model = findModel(ctx.modelRegistry, {
			source: "session",
			raw: refToString(session.selection),
			...session.selection,
		});
		if (model) return { model, source: "session", ref: refToString(session.selection) };
	}

	const env = process.env[COMPACT_MODEL_ENV]?.trim();
	if (env) {
		const separator = env.indexOf("/");
		const model =
			separator > 0
				? findModel(ctx.modelRegistry, {
						source: "env",
						raw: env,
						provider: env.slice(0, separator),
						modelId: env.slice(separator + 1),
					})
				: findModel(ctx.modelRegistry, { source: "env", raw: env, modelId: env });
		if (model) return { model, source: "env", ref: `${model.provider}/${model.id}` };
	}

	if (loaded.state.provider && loaded.state.modelId) {
		const ref = `${loaded.state.provider}/${loaded.state.modelId}`;
		const model = findModel(ctx.modelRegistry, {
			source: "state",
			raw: ref,
			provider: loaded.state.provider,
			modelId: loaded.state.modelId,
		});
		if (model) return { model, source: "state", ref };
		// Persisted but unavailable: warn once per session, then fall through so
		// built-in compaction still runs.
		if (!session.warnedRefs.has(ref)) {
			session.warnedRefs.add(ref);
			ctx.ui.notify(
				`Compaction summariser ${ref} is no longer available. Compaction is using the session model. Re-pick with /compact-model.`,
				"warning",
			);
		}
	}

	return undefined;
}

export async function handleSessionBeforeCompact(
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
	session: SummariserSession,
	deps: SummariserDeps = { compact: hostCompact },
): Promise<CompactHookResult | undefined> {
	if (event.signal.aborted) return undefined;

	let resolved: ResolvedSummariser | undefined;
	try {
		resolved = await resolveSummariserModel(ctx, session);
	} catch (error) {
		ctx.ui.notify(
			`Compaction summariser selection failed: ${describeError(error)}. Using the session model.`,
			"warning",
		);
		return undefined;
	}
	if (!resolved) return undefined;

	const { model, ref } = resolved;

	// Selecting the session model is a no-op; let the host do exactly what it
	// would have done without this extension installed.
	if (ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) {
		return undefined;
	}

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

	let result: CompactionResult;
	try {
		result = await deps.compact(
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
	} catch (error) {
		if (event.signal.aborted) return undefined;
		ctx.ui.notify(
			`Compaction with ${ref} failed: ${describeError(error)}. Falling back to the session model.`,
			"warning",
		);
		return undefined;
	}

	if (event.signal.aborted) return undefined;

	return { compaction: result };
}
