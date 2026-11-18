/**
 * Reads qi's built-in compaction-model setting.
 *
 * CONTRACT: returns a normalised ref (`"provider/modelId"`), or `undefined`
 * when the setting is absent, empty, or not the documented object shape.
 *
 * Confirmed against `@bramburn/qi-coding-agent` 0.85.2:
 * - the setting is the top-level `compactionModel` key in qi's settings;
 * - its shape is `{ provider: string; modelId: string }`;
 * - it is not exposed on `ExtensionContext` or on
 *   `event.preparation.settings`; the only documented accessor is the exported
 *   `SettingsManager` (`create()` + `getCompactionModel()`), which applies the
 *   same global/project merge the host uses.
 *
 * R-SUMMODEL-016: this is the only file that may know the setting's shape.
 * Everything downstream compares refs via `sameModel()` in `src/effective.ts`.
 */

import { type ExtensionContext, SettingsManager } from "@bramburn/qi-coding-agent";

/** The one method this module needs from the host settings manager. */
export type HostSettingsReader = Pick<SettingsManager, "getCompactionModel">;

export function readHostCompactionModel(
	ctx: Pick<ExtensionContext, "cwd">,
	settings?: HostSettingsReader,
): string | undefined {
	try {
		const reader = settings ?? SettingsManager.create(ctx.cwd);
		return refFromSetting(reader.getCompactionModel());
	} catch {
		// A malformed or unreadable settings file must never break compaction.
		return undefined;
	}
}

/** Converts the host's object shape into the ref format used across the extension. */
export function refFromSetting(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const { provider, modelId } = value as { provider?: unknown; modelId?: unknown };
	if (typeof provider !== "string" || !provider.trim()) return undefined;
	if (typeof modelId !== "string" || !modelId.trim()) return undefined;
	return `${provider.trim()}/${modelId.trim()}`;
}
