/**
 * Persisted selection state for the compaction summariser model.
 *
 * The state lives in an extension-owned file, never in qi's settings schema, so
 * installing or removing this extension never requires a settings migration.
 *
 * v3 (ADR-0007/0008): `{ version: 3, selection, proactiveThreshold?,
 * updatedAt }`. Reads are total, writes are atomic, and v1/v2 documents are
 * migrated lazily after a one-time `.v1.bak` / `.v2.bak` backup. Invalid
 * documents are quarantined as `<path>.corrupt-<timestamp>` instead of being
 * overwritten.
 */

import { rename } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@bramburn/qi-coding-agent";
import type { ModelRef } from "./resolve.ts";
import { deleteFile, fileExists, readTextIfExists, writeTextAtomic } from "./storage.ts";

export const STATE_VERSION = 3;
export type { ModelRef };

/** v2: the on-disk shape before proactive threshold persistence. */
export interface PersistedStateV2 {
	version: 2;
	selection: ModelRef | null;
	/** ISO-8601; written on every save. */
	updatedAt: string;
}

/** v3: the on-disk shape after this change. */
export interface PersistedStateV3 {
	version: 3;
	selection: ModelRef | null;
	/** Proactive compaction threshold (ADR-0008); absent means the default. */
	proactiveThreshold?: number;
	/** ISO-8601; written on every save. */
	updatedAt: string;
}

export type MigrationOutcome = "missing" | "already-v3" | "migrated" | "quarantined";

export interface LoadedSelection {
	state: PersistedStateV3;
	/** Set when an older file was upgraded in memory (and re-written atomically). */
	migratedFrom?: 1 | 2;
	/** Set when the file existed but was unreadable/invalid; caller reports once. */
	problem?: string;
}

interface LoadOutcome extends LoadedSelection {
	status: MigrationOutcome;
}

/** Deterministic timestamp for an empty state, so repeated loads are identical. */
const EMPTY_UPDATED_AT = new Date(0).toISOString();

function emptyState(): PersistedStateV3 {
	return { version: STATE_VERSION, selection: null, updatedAt: EMPTY_UPDATED_AT };
}

export function getStatePath(): string {
	return join(getAgentDir(), "extensions", "qi-compact-summariser", "state.json");
}

/** Flatten a loaded state for callers that speak `{ provider, modelId }`. */
export function stateFields(state: PersistedStateV3): { provider: string | null; modelId: string | null } {
	return state.selection
		? { provider: state.selection.provider, modelId: state.selection.modelId }
		: { provider: null, modelId: null };
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strict: non-empty provider and modelId strings, or `null`. */
function parseSelection(value: unknown): ModelRef | null | undefined {
	if (value === null) return null;
	if (!isRecord(value)) return undefined;
	const { provider, modelId } = value;
	if (typeof provider !== "string" || provider.length === 0) return undefined;
	if (typeof modelId !== "string" || modelId.length === 0) return undefined;
	return { provider, modelId };
}

/** `undefined` when absent; `false` when present but invalid. */
function parseThreshold(value: unknown): number | undefined | false {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return false;
}

/**
 * Map a v1 document (`{ version: 1, provider, modelId, selectedAt }`) to v2.
 * Throws on shapes that are not a usable v1 document, so the caller can
 * quarantine instead of guessing.
 */
export function migrateV1ToV2(raw: unknown): PersistedStateV2 {
	if (!isRecord(raw) || raw.version !== 1) {
		throw new Error("not a version 1 state document");
	}
	const { provider, modelId, selectedAt } = raw;
	if (provider !== null && typeof provider !== "string") {
		throw new Error("version 1 provider must be a string or null");
	}
	if (modelId !== null && typeof modelId !== "string") {
		throw new Error("version 1 modelId must be a string or null");
	}
	if (selectedAt !== null && typeof selectedAt !== "string") {
		throw new Error("version 1 selectedAt must be a string or null");
	}
	if (!provider || !modelId) return { version: 2, selection: null, updatedAt: EMPTY_UPDATED_AT };
	return {
		version: 2,
		selection: { provider, modelId },
		updatedAt: selectedAt ?? EMPTY_UPDATED_AT,
	};
}

/** Carry a validated v2 document forward without changing its values. */
export function migrateV2ToV3(raw: unknown): PersistedStateV3 {
	if (!isRecord(raw) || raw.version !== 2) {
		throw new Error("not a version 2 state document");
	}
	const selection = parseSelection(raw.selection);
	if (selection === undefined) {
		throw new Error("selection must be { provider, modelId } or null");
	}
	if (typeof raw.updatedAt !== "string") {
		throw new Error("updatedAt must be a string");
	}
	return { version: 3, selection, updatedAt: raw.updatedAt };
}

function serialize(state: PersistedStateV3): string {
	return `${JSON.stringify(state, null, "\t")}\n`;
}

/** Best-effort move of an unusable file out of the way. */
async function quarantine(path: string, reason: string): Promise<string> {
	const target = `${path}.corrupt-${Date.now()}`;
	try {
		await rename(path, target);
		return `${reason}; moved it to ${target}`;
	} catch {
		return `${reason}; could not move it aside, ignoring it`;
	}
}

/** Keep the original bytes once; never overwrite an existing backup. */
async function backupOnce(backup: string, raw: string): Promise<void> {
	if (await fileExists(backup)) return;
	await writeTextAtomic(backup, raw);
}

async function loadStateAt(path: string): Promise<LoadOutcome> {
	let raw: string | undefined;
	try {
		raw = await readTextIfExists(path);
	} catch (error) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Could not read ${path}: ${describeError(error)}`),
			status: "quarantined",
		};
	}
	if (raw === undefined) {
		return { state: emptyState(), status: "missing" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Could not parse ${path} as JSON`),
			status: "quarantined",
		};
	}
	if (!isRecord(parsed)) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: expected a JSON object`),
			status: "quarantined",
		};
	}

	if (parsed.version === 1) {
		let migrated: PersistedStateV3;
		try {
			migrated = migrateV2ToV3(migrateV1ToV2(parsed));
		} catch (error) {
			return {
				state: emptyState(),
				problem: await quarantine(path, `Ignoring ${path}: ${describeError(error)}`),
				status: "quarantined",
			};
		}
		try {
			await backupOnce(`${path}.v1.bak`, raw);
			await writeTextAtomic(path, serialize(migrated));
			return { state: migrated, migratedFrom: 1, status: "migrated" };
		} catch (error) {
			return {
				state: migrated,
				migratedFrom: 1,
				problem: `Migrated ${path} in memory but could not persist it: ${describeError(error)}`,
				status: "migrated",
			};
		}
	}

	if (parsed.version === 2) {
		let migrated: PersistedStateV3;
		try {
			migrated = migrateV2ToV3(parsed);
		} catch (error) {
			return {
				state: emptyState(),
				problem: await quarantine(path, `Ignoring ${path}: ${describeError(error)}`),
				status: "quarantined",
			};
		}
		try {
			await backupOnce(`${path}.v2.bak`, raw);
			await writeTextAtomic(path, serialize(migrated));
			return { state: migrated, migratedFrom: 2, status: "migrated" };
		} catch (error) {
			return {
				state: migrated,
				migratedFrom: 2,
				problem: `Migrated ${path} in memory but could not persist it: ${describeError(error)}`,
				status: "migrated",
			};
		}
	}

	if (parsed.version !== STATE_VERSION) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: unsupported version ${String(parsed.version)}`),
			status: "quarantined",
		};
	}

	const selection = parseSelection(parsed.selection);
	if (selection === undefined) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: selection must be { provider, modelId } or null`),
			status: "quarantined",
		};
	}
	if (typeof parsed.updatedAt !== "string") {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: updatedAt must be a string`),
			status: "quarantined",
		};
	}
	const proactiveThreshold = parseThreshold(parsed.proactiveThreshold);
	if (proactiveThreshold === false) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: proactiveThreshold must be a finite number`),
			status: "quarantined",
		};
	}

	return {
		state: {
			version: 3,
			selection,
			...(proactiveThreshold === undefined ? {} : { proactiveThreshold }),
			updatedAt: parsed.updatedAt,
		},
		status: "already-v3",
	};
}

/**
 * Read the persisted selection.
 *
 * Every failure mode degrades to "no selection" and quarantines the bad file;
 * a broken state file must never break compaction.
 */
export async function loadSelection(): Promise<LoadedSelection> {
	const { status: _status, ...loaded } = await loadStateAt(getStatePath());
	return loaded;
}

/**
 * Persist a selection atomically as a full v3 document.
 *
 * An existing `proactiveThreshold` is preserved: selecting a model must not
 * silently reset the user's proactive setting.
 */
export async function saveSelection(provider: string, modelId: string): Promise<void> {
	const existing = await loadSelection().catch(() => undefined);
	const state: PersistedStateV3 = {
		version: STATE_VERSION,
		selection: { provider, modelId },
		...(existing?.state.proactiveThreshold === undefined
			? {}
			: { proactiveThreshold: existing.state.proactiveThreshold }),
		updatedAt: new Date().toISOString(),
	};
	await writeTextAtomic(getStatePath(), serialize(state));
}

export async function clearSelection(): Promise<void> {
	const path = getStatePath();
	if (await fileExists(path)) {
		await deleteFile(path);
	}
}

/**
 * One-time explicit migration entry point (`bun run migrate-state`), or lazy
 * upgrade through `loadSelection()`. Never creates a file when none exists.
 */
export async function runStateMigration(path: string): Promise<{ outcome: MigrationOutcome; detail?: string }> {
	const loaded = await loadStateAt(path);
	switch (loaded.status) {
		case "missing":
			return { outcome: "missing" };
		case "already-v3":
			return { outcome: "already-v3" };
		case "migrated":
			return { outcome: "migrated", detail: loaded.problem };
		case "quarantined":
			return { outcome: "quarantined", detail: loaded.problem };
	}
}
