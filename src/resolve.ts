/**
 * Selection precedence: in-session override, then `QI_COMPACT_MODEL`, then the
 * persisted state file.
 *
 * Resolution is kept free of I/O so the ordering can be tested directly. Each
 * attempt carries the source that produced it so `/compact-model status` can
 * report where the effective selection came from.
 */

import type { Api, Model } from "@bramburn/qi-ai";
import type { ModelRegistry } from "@bramburn/qi-coding-agent";

export type SelectionSource = "session" | "env" | "state";

export interface ModelRef {
	provider: string;
	modelId: string;
}

export interface SelectionAttempt {
	source: SelectionSource;
	/** Text the attempt was parsed from, used in diagnostics. */
	raw: string;
	provider?: string;
	modelId: string;
}

export interface Selection extends ModelRef {
	source: SelectionSource;
}

export const COMPACT_MODEL_ENV = "QI_COMPACT_MODEL";

/**
 * Parse `<provider>/<modelId>` or a bare `<modelId>`.
 *
 * Provider ids never contain `/`, but model ids routinely do
 * (`openrouter/anthropic/claude-sonnet-4`), so split on the first separator
 * only.
 */
export function parseModelRef(raw: string): { provider?: string; modelId: string } | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const separator = trimmed.indexOf("/");
	if (separator <= 0 || separator === trimmed.length - 1) {
		return { modelId: trimmed };
	}
	return { provider: trimmed.slice(0, separator), modelId: trimmed.slice(separator + 1) };
}

/**
 * Ordered list of selections to try. The first one that resolves to a known
 * model wins.
 */
export function selectionAttempts(input: { session?: ModelRef; env?: string; state?: ModelRef }): SelectionAttempt[] {
	const attempts: SelectionAttempt[] = [];

	if (input.session) {
		attempts.push({ source: "session", raw: refToString(input.session), ...input.session });
	}

	const env = input.env?.trim();
	if (env) {
		const parsed = parseModelRef(env);
		if (parsed) {
			attempts.push({ source: "env", raw: env, provider: parsed.provider, modelId: parsed.modelId });
		}
	}

	if (input.state) {
		attempts.push({ source: "state", raw: refToString(input.state), ...input.state });
	}

	return attempts;
}

export function refToString(ref: ModelRef): string {
	return `${ref.provider}/${ref.modelId}`;
}

/**
 * Resolve an attempt against the registry. A bare model id matches any provider
 * that exposes it; an ambiguous bare id resolves to the first provider in the
 * registry's deterministic ordering.
 */
export function findModel(registry: ModelRegistry, attempt: SelectionAttempt): Model<Api> | undefined {
	if (attempt.provider) {
		return registry.find(attempt.provider, attempt.modelId);
	}
	return registry.getAll().find((model) => model.id === attempt.modelId);
}

/** First attempt that resolves to a known model. */
export function resolveAttempt(
	registry: ModelRegistry,
	attempts: SelectionAttempt[],
): { model: Model<Api>; selection: Selection } | undefined {
	for (const attempt of attempts) {
		const model = findModel(registry, attempt);
		if (model) {
			return { model, selection: { source: attempt.source, provider: model.provider, modelId: model.id } };
		}
	}
	return undefined;
}
