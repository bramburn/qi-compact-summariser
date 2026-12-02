/**
 * Persisted selection state for the compaction summariser model.
 *
 * The state lives in an extension-owned file, never in qi's settings schema, so
 * installing or removing this extension never requires a settings migration.
 *
 * v2 (ADR-0007): the document stores `selection` plus `updatedAt`. Reads are
 * total, writes are atomic, and a v1 document is migrated lazily to v2 after a
 * one-time `.v1.bak` backup. Invalid documents are quarantined as
 * `<path>.corrupt-<timestamp>` instead of being overwritten.
 */

import { rename } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@bramburn/qi-coding-agent";
import type { ModelRef } from "./resolve.ts";
import { deleteFile, fileExists, readTextIfExists, writeTextAtomic } from "./storage.ts";

export const STATE_VERSION = 2;
export type { ModelRef };

/** v2: the on-disk shape after this change. */
export interface PersistedStateV2 {
	version: 2;
	selection: ModelRef | null;
	/** ISO-8601; written on every save. */
	updatedAt: string;
}

export type MigrationOutcome = "missing" | "already-v2" | "migrated" | "quarantined";

export interface LoadedSelection {
	state: PersistedStateV2;
	/** Set when a v1 file was upgraded in memory (and re-written atomically). */
	migratedFrom?: 1;
	/** Set when the file existed but was unreadable/invalid; caller reports once. */
	problem?: string;
}

interface LoadOutcome extends LoadedSelection {
	status: MigrationOutcome;
}

/** Deterministic timestamp for an empty state, so repeated loads are identical. */
const EMPTY_UPDATED_AT = new Date(0).toISOString();

function emptyState(): PersistedStateV2 {
	return { version: STATE_VERSION, selection: null, updatedAt: EMPTY_UPDATED_AT };
}

export function getStatePath(): string {
	return join(getAgentDir(), "extensions", "qi-compact-summariser", "state.json");
}

/** Flatten a loaded state for callers that speak `{ provider, modelId }`. */
export function stateFields(state: PersistedStateV2): { provider: string | null; modelId: string | null } {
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
	if (!provider || !modelId) return emptyState();
	return {
		version: 2,
		selection: { provider, modelId },
		updatedAt: selectedAt ?? EMPTY_UPDATED_AT,
	};
}

function serialize(state: PersistedStateV2): string {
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

/** Keep the original v1 bytes once; never overwrite an existing backup. */
async function backupV1(path: string, raw: string): Promise<void> {
	const backup = `${path}.v1.bak`;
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
		let migrated: PersistedStateV2;
		try {
			migrated = migrateV1ToV2(parsed);
		} catch (error) {
			return {
				state: emptyState(),
				problem: await quarantine(path, `Ignoring ${path}: ${describeError(error)}`),
				status: "quarantined",
			};
		}
		try {
			await backupV1(path, raw);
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

	return { state: { version: 2, selection, updatedAt: parsed.updatedAt }, status: "already-v2" };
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

/** Persist a selection atomically as a full v2 document. */
export async function saveSelection(provider: string, modelId: string): Promise<void> {
	const state: PersistedStateV2 = {
		version: STATE_VERSION,
		selection: { provider, modelId },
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
		case "already-v2":
			return { outcome: "already-v2" };
		case "migrated":
			return { outcome: "migrated", detail: loaded.problem };
		case "quarantined":
			return { outcome: "quarantined", detail: loaded.problem };
	}
}
