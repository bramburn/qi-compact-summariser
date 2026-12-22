/**
 * Candidate enumeration and display.
 *
 * Candidates come from the host model registry, so built-in catalog models,
 * `models.json` entries, and extension-registered models are all included. The
 * registry is the single source of truth; this module never parses
 * `models.json` itself.
 */

import type { Api, Model } from "@bramburn/qi-ai";
import type { ModelRegistry } from "@bramburn/qi-coding-agent";
import { fuzzyFilter } from "@bramburn/qi-tui";
import { isScaleDownSummariser, isUnsupportedScaleDownDirect, resolveScaleDownBudget } from "./providers/scaledown.ts";
import { getModelSelectorSearchText } from "./search.ts";

export const MAX_PICKER_OPTIONS = 300;

/** Rows rendered at once by the searchable picker; the full list stays filterable. */
export const PICKER_VIEWPORT_ROWS = 12;

export interface Candidate {
	provider: string;
	modelId: string;
	name: string;
	api: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	/**
	 * Text used for fuzzy matching. Built with `getModelSelectorSearchText` from
	 * `src/search.ts`, which mirrors qi's `/model` selector variant.
	 */
	searchText: string;
	/** Single-line description shown next to the option. */
	detail: string;
	/** `provider/modelId`, the value persisted to state. */
	ref: string;
}

export function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "?";
	if (tokens >= 1_000_000) {
		const millions = tokens / 1_000_000;
		return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
	}
	if (tokens >= 1_000) {
		const thousands = tokens / 1_000;
		return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`;
	}
	return String(tokens);
}

/**
 * Effective output budget shown and ranked by the picker. ScaleDown's direct
 * route caps output at 4000 tokens even when the registry advertises more, so
 * display the route-aware number (ADR-0009 addendum 3, R-SUMMODEL-026).
 */
export function outputBudget(model: Model<Api>): number {
	return isScaleDownSummariser(model) ? resolveScaleDownBudget(model) : model.maxTokens;
}

/**
 * Build a candidate from any registry model, including one the host selector
 * returned. `adaptedProviders` are the providers whose non-streaming direct
 * transport was registered (ADR-0013); their rows advertise the transport
 * instead of the streaming limitation.
 */
export function toCandidate(model: Model<Api>, adaptedProviders?: ReadonlySet<string>): Candidate {
	const maxTokens = outputBudget(model);
	const parts = [`ctx ${formatTokens(model.contextWindow)}`, `out ${formatTokens(maxTokens)}`];
	if (isUnsupportedScaleDownDirect(model)) {
		parts.push(adaptedProviders?.has(model.provider) ? "non-streaming transport" : "streaming unsupported");
	}
	if (model.reasoning) parts.push("reasoning");
	return {
		provider: model.provider,
		modelId: model.id,
		name: model.name,
		api: model.api,
		contextWindow: model.contextWindow,
		maxTokens,
		reasoning: model.reasoning,
		searchText: getModelSelectorSearchText({ id: model.id, provider: model.provider, name: model.name }),
		detail: parts.join(", "),
		ref: `${model.provider}/${model.id}`,
	};
}

/**
 * All known models, largest output budget first. Output budget is the number
 * that decides whether a summary truncates, so it leads the ordering.
 */
export function collectCandidates(registry: ModelRegistry, adaptedProviders?: ReadonlySet<string>): Candidate[] {
	return registry
		.getAll()
		.map((model) => toCandidate(model, adaptedProviders))
		.sort((left, right) => {
			if (right.maxTokens !== left.maxTokens) return right.maxTokens - left.maxTokens;
			if (left.provider !== right.provider) return left.provider.localeCompare(right.provider);
			return left.modelId.localeCompare(right.modelId);
		});
}

/**
 * Fuzzy filtering with the same semantics as qi's `/model` picker.
 *
 * `fuzzyFilter` supplies the ranking; ties are broken by the incoming order, which
 * `collectCandidates` already makes deterministic (output budget desc, then provider,
 * then id). Callers must reset any highlight to index 0 when the query changes -
 * never clamp a stale index into the shorter result set.
 */
export function filterCandidates(candidates: Candidate[], query: string): Candidate[] {
	const trimmed = query.trim();
	if (!trimmed) return candidates;
	return fuzzyFilter(candidates, trimmed, (candidate) => candidate.searchText);
}

/** Ranked candidates for a query, using the selector search text. Empty query returns all. */
export function searchCandidates(candidates: Candidate[], query: string): Candidate[] {
	return filterCandidates(candidates, query);
}

/** Stable display label. Not unique - never use as a map key (see openPicker bug note). */
export function candidateLabel(candidate: Candidate): string {
	return `${candidate.ref} — ${candidate.detail}`;
}

export interface SelectOption {
	label: string;
	candidate: Candidate;
}

/**
 * Unique labels for `ctx.ui.select`, paired with their candidate by position.
 *
 * Labels are not unique on their own (two registry entries can render the same
 * `ref - detail`). Duplicate labels get a numeric suffix so every candidate stays
 * selectable and lookup can never collapse two rows into one.
 */
export function buildSelectOptions(candidates: Candidate[]): SelectOption[] {
	const counts = new Map<string, number>();
	return candidates.map((candidate) => {
		const base = candidateLabel(candidate);
		const seen = (counts.get(base) ?? 0) + 1;
		counts.set(base, seen);
		return { label: seen === 1 ? base : `${base} (${seen})`, candidate };
	});
}

export function describeCandidate(candidate: Candidate): string {
	return `${candidate.name} (${candidate.ref}) — ${candidate.detail}, ${candidate.api}`;
}

export function findCandidate(candidates: Candidate[], provider: string, modelId: string): Candidate | undefined {
	return candidates.find((candidate) => candidate.provider === provider && candidate.modelId === modelId);
}

/** Effective summariser output budget, mirroring the host formula. */
export function summaryBudget(model: Model<Api>, settings: { summaryMaxTokens?: number }): number {
	const floor = Math.max(Math.floor(0.8 * 16384), 16_000);
	const modelCap = isScaleDownSummariser(model)
		? resolveScaleDownBudget(model)
		: model.maxTokens > 0
			? model.maxTokens
			: Number.POSITIVE_INFINITY;
	return Math.min(floor, modelCap, settings.summaryMaxTokens ?? 16_384);
}
