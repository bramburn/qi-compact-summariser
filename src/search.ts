/**
 * Model search text, mirroring qi's `/model` selector search semantics.
 *
 * SOURCE OF TRUTH: packages/coding-agent/src/modes/interactive/model-search.ts
 * - getModelSearchText() (generic; bare id FIRST)
 * - getModelSelectorSearchText() (selector; bare id deliberately NOT first)
 *
 * These two functions are NOT interchangeable. The selector variant keeps the bare
 * model id out of the leading position so that an exact provider-prefixed query
 * outranks proxy-provider ids such as `openrouter/openai/gpt-5`. Using the generic
 * variant here would let the proxy entry match `openai/gpt-5` at index 0 and tie or
 * beat the genuine model. See qi regression 7209 for the related selection-reset
 * behaviour this file's consumers must honour.
 *
 * `model-search.ts` is not exported from `@bramburn/qi-coding-agent`, so it is
 * mirrored here. R-SUMMODEL-014 requires this comment to name the source so drift
 * is visible; a test in test/search.test.ts pins the exact output.
 */

export interface ModelSearchItem {
	id: string;
	provider: string;
	name?: string;
}

/** Generic variant. Kept for parity only - picker code must NOT use this. */
export function getModelSearchText(item: ModelSearchItem): string {
	const { id, provider } = item;
	const name = item.name ? ` ${item.name}` : "";
	return `${id} ${provider} ${provider}/${id} ${provider} ${id}${name}`;
}

/** Selector variant. This is what `/compact-model` ranking uses. */
export function getModelSelectorSearchText(item: ModelSearchItem): string {
	const { id, provider } = item;
	const name = item.name ? ` ${item.name}` : "";
	return `${provider} ${provider}/${id} ${provider} ${id}${name}`;
}
