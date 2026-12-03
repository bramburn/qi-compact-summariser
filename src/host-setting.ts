/**
 * Reads and writes qi's built-in compaction-model setting.
 *
 * CONTRACT: reads normalise to `"provider/modelId"`; writes go through the
 * documented `SettingsManager.setCompactionModel()` API only.
 *
 * Confirmed against `@bramburn/qi-coding-agent` 0.85.2 (G1/G2, ADR-0010):
 * - the setting is the top-level `compactionModel` key in qi's **global**
 *   settings file (`<agentDir>/settings.json`); the setter is global-only;
 * - `setCompactionModel()` mutates memory and enqueues a locked write, and it
 *   never throws for I/O failures: errors surface through `drainErrors()`
 *   after `flush()`; a pre-existing load error makes the write a no-op;
 * - a `SettingsManager.create()` instance reads the files at construction and
 *   there is no watcher, so a write from a *separate* instance lands on disk
 *   but a running host session keeps its cached value until
 *   `settingsManager.reload()` (`/reload`) or restart.
 *
 * R-SUMMODEL-016: this is the only file that may know the setting's shape.
 */

import { type ExtensionContext, SettingsManager } from "@bramburn/qi-coding-agent";

/** The documented surface this module needs from the host settings manager. */
export type HostSettingsReader = Pick<SettingsManager, "getCompactionModel">;

/**
 * Writer surface. `flush`/`drainErrors` are optional so tests can inject a
 * minimal fake; when absent, a successful `setCompactionModel()` call is
 * treated as success.
 */
export type HostSettingsWriter = Pick<SettingsManager, "getCompactionModel" | "setCompactionModel"> &
	Partial<Pick<SettingsManager, "flush" | "drainErrors">>;

/** Global settings key and scope, for docs and rollback instructions. */
export const HOST_SETTING_KEY = "compactionModel";
export const HOST_SETTING_SCOPE = "global";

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

export interface WriteResult {
	ok: boolean;
	error?: string;
}

/**
 * Set (or, with `undefined`, clear) qi's `compactionModel` in global settings.
 *
 * Async because the host persists through a queue: the only way to know a write
 * landed is to await `flush()` and inspect `drainErrors()`. Errors are reported
 * as data; this function never throws.
 */
export async function writeHostCompactionModel(
	ctx: Pick<ExtensionContext, "cwd">,
	ref: { provider: string; modelId: string } | undefined,
	settings?: HostSettingsWriter,
): Promise<WriteResult> {
	let manager: HostSettingsWriter;
	try {
		manager = settings ?? SettingsManager.create(ctx.cwd);
	} catch (error) {
		return { ok: false, error: describeError(error) };
	}

	try {
		const drain = manager.drainErrors?.bind(manager);
		// A pre-existing load error makes `save()` a silent no-op; treat it as a
		// write failure instead of reporting a success that never happened.
		const before = drain?.() ?? [];
		if (before.length > 0) return { ok: false, error: describeSettingsError(before[0]) };

		manager.setCompactionModel(ref ? { provider: ref.provider, modelId: ref.modelId } : undefined);
		await manager.flush?.();

		const after = drain?.() ?? [];
		if (after.length > 0) return { ok: false, error: describeSettingsError(after[0]) };
		return { ok: true };
	} catch (error) {
		return { ok: false, error: describeError(error) };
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

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function describeSettingsError(error: { scope?: string; path?: string; error?: Error } | undefined): string {
	if (!error) return "unknown settings error";
	const scope = error.scope ? ` (${error.scope})` : "";
	const where = error.path ? ` ${error.path}` : "";
	return `${describeError(error.error ?? error)}${scope}${where}`;
}
