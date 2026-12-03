/**
 * Single decision point: which model summarises, and whether this extension
 * should act at all.
 *
 * ADR-0010 makes qi's `compactionModel` setting the single persisted argument.
 * The extension only acts when:
 * 1. a volatile write-failure fallback is set (this session only), or
 * 2. `QI_COMPACT_MODEL` resolves, or
 * 3. qi's setting resolves to a ScaleDown adapter model (ADR-0009) — the host
 *    cannot call ScaleDown safely because it sends tool messages.
 *
 * Everything else abstains: the host owns compaction with its own credentials,
 * model choice, and `replayPrefix`.
 *
 * Precedence (R-SUMMODEL-033): fallback > env > qi setting (adapter only) >
 * session model.
 *
 * Callers must never compare refs themselves; use `sameModel()`.
 */

import type { Api, Model } from "@bramburn/qi-ai";
import type { ModelRegistry } from "@bramburn/qi-coding-agent";
import { isScaleDownSummariser } from "./providers/scaledown.ts";
import { COMPACT_MODEL_ENV, parseModelRef } from "./resolve.ts";
import type { SummariserSession } from "./session.ts";

export type PlanSource = "fallback" | "env" | "host-setting-adapter";

export type SummariserPlan =
	| {
			kind: "abstain";
			reason: "host-owned";
			hostRef?: string;
	  }
	| {
			kind: "use";
			model: Model<Api>;
			provider: string;
			modelId: string;
			source: PlanSource;
			hostRef?: string;
			/** True when this choice is explicitly overriding a different qi setting. */
			overridesHost: boolean;
	  };

export interface PlanInput {
	registry: ModelRegistry;
	session: SummariserSession;
	/** qi's setting, already normalised by `readHostCompactionModel()`. */
	hostRef?: string;
	env?: string;
}

function normalizeRef(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : undefined;
}

function resolveRef(registry: ModelRegistry, ref: string): Model<Api> | undefined {
	const parsed = parseModelRef(ref);
	if (!parsed) return undefined;
	if (parsed.provider) return registry.find(parsed.provider, parsed.modelId);
	return registry.getAll().find((model) => model.id === parsed.modelId);
}

/** Resolve the env override, if any. Kept separate so `status` can show it. */
export function resolveEnvSelection(
	registry: ModelRegistry,
	env: string | undefined,
): { model: Model<Api>; provider: string; modelId: string } | undefined {
	const raw = normalizeRef(env);
	if (!raw) return undefined;
	const model = resolveRef(registry, raw);
	return model ? { model, provider: model.provider, modelId: model.id } : undefined;
}

export function planSummariser(input: PlanInput): SummariserPlan {
	const hostRef = normalizeRef(input.hostRef);

	// 1. Volatile write-failure fallback: this session only, but it wins over
	// everything because the user just made the choice and was told it applies.
	const fallback = input.session.selection;
	if (fallback) {
		const model = input.registry.find(fallback.provider, fallback.modelId);
		if (model) {
			return {
				kind: "use",
				model,
				provider: model.provider,
				modelId: model.id,
				source: "fallback",
				hostRef,
				overridesHost: hostRef !== undefined && !sameModel(hostRef, model),
			};
		}
	}

	// 2. QI_COMPACT_MODEL env override.
	const env = resolveEnvSelection(input.registry, input.env ?? process.env[COMPACT_MODEL_ENV]);
	if (env) {
		return {
			kind: "use",
			model: env.model,
			provider: env.provider,
			modelId: env.modelId,
			source: "env",
			hostRef,
			overridesHost: hostRef !== undefined && !sameModel(hostRef, env.model),
		};
	}

	// 3. qi's setting: only adapter models are intercepted. A non-adapter (or
	// unresolvable) qi setting stays host-owned.
	if (hostRef) {
		const model = resolveRef(input.registry, hostRef);
		if (model && isScaleDownSummariser(model)) {
			return {
				kind: "use",
				model,
				provider: model.provider,
				modelId: model.id,
				source: "host-setting-adapter",
				hostRef,
				overridesHost: false,
			};
		}
	}

	return { kind: "abstain", reason: "host-owned", hostRef };
}

/** Human-readable source label used by status and advisories. */
export function describeSource(source: PlanSource | "session" | "host-setting"): string {
	switch (source) {
		case "fallback":
			return "session-only fallback (settings write failed)";
		case "env":
			return `QI_COMPACT_MODEL`;
		case "host-setting-adapter":
			return "qi compaction model";
		case "host-setting":
			return "qi compaction model";
		case "session":
			return "session model";
	}
}

/** Bare host refs match on model id only; provider-qualified refs match on both. */
export function sameModel(hostRef: string, selection: { provider?: string; modelId?: string; id?: string }): boolean {
	const candidate = selection.modelId ?? selection.id ?? "";
	const slash = hostRef.indexOf("/");
	if (slash === -1) return hostRef.toLowerCase() === candidate.toLowerCase();

	const provider = hostRef.slice(0, slash).toLowerCase();
	const modelId = hostRef.slice(slash + 1).toLowerCase();
	if (modelId !== candidate.toLowerCase()) return false;
	return !selection.provider || provider === selection.provider.toLowerCase();
}
