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

export const MAX_PICKER_OPTIONS = 300;

export interface Candidate {
	provider: string;
	modelId: string;
	name: string;
	api: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	/** Text used for fuzzy matching, mirroring the `/model` picker. */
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

function toCandidate(model: Model<Api>): Candidate {
	const parts = [`ctx ${formatTokens(model.contextWindow)}`, `out ${formatTokens(model.maxTokens)}`];
	if (model.reasoning) parts.push("reasoning");
	return {
		provider: model.provider,
		modelId: model.id,
		name: model.name,
		api: model.api,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		searchText: `${model.provider}/${model.id} ${model.name}`,
		detail: parts.join(", "),
		ref: `${model.provider}/${model.id}`,
	};
}

/**
 * All known models, largest output budget first. Output budget is the number
 * that decides whether a summary truncates, so it leads the ordering.
 */
export function collectCandidates(registry: ModelRegistry): Candidate[] {
	return registry
		.getAll()
		.map(toCandidate)
		.sort((left, right) => {
			if (right.maxTokens !== left.maxTokens) return right.maxTokens - left.maxTokens;
			if (left.provider !== right.provider) return left.provider.localeCompare(right.provider);
			return left.modelId.localeCompare(right.modelId);
		});
}

/** Fuzzy filtering with the same semantics as the `/model` picker. */
export function filterCandidates(candidates: Candidate[], query: string): Candidate[] {
	const trimmed = query.trim();
	if (!trimmed) return candidates;
	return fuzzyFilter(candidates, trimmed, (candidate) => candidate.searchText);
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
	const modelCap = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
	return Math.min(floor, modelCap, settings.summaryMaxTokens ?? 16_384);
}
