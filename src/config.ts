/**
 * Persisted state for the compaction summariser.
 *
 * v4 (ADR-0010): qi's `compactionModel` setting is the single source of truth,
 * so the extension no longer persists a selection. The state file carries only
 * the proactive threshold (ADR-0008) and a strict `selection: null` marker so
 * old documents remain detectable.
 *
 * Reads are total, writes atomic, and v1/v2/v3 documents migrate lazily with a
 * one-time byte-identical `.v1.bak` / `.v2.bak` / `.v3.bak`. A v3 selection is
 * imported into qi's setting exactly once (R-SUMMODEL-031): an existing qi
 * setting wins, and a failed settings write leaves the v3 file untouched so the
 * next load retries.
 */

import { rename } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@bramburn/qi-coding-agent";
import { type HostSettingsWriter, readHostCompactionModel, writeHostCompactionModel } from "./host-setting.ts";
import type { ModelRef } from "./resolve.ts";
import { deleteFile, fileExists, readTextIfExists, writeTextAtomic } from "./storage.ts";

export const STATE_VERSION = 4;
export type { ModelRef };

export interface PersistedStateV2 {
	version: 2;
	selection: ModelRef | null;
	updatedAt: string;
}

export interface PersistedStateV3 {
	version: 3;
	selection: ModelRef | null;
	proactiveThreshold?: number;
	updatedAt: string;
}

/** v4 on-disk shape. `selection` is a strict `null`; nothing else is valid. */
export interface PersistedStateV4 {
	version: 4;
	selection: null;
	proactiveThreshold?: number;
	updatedAt: string;
}

/** v4 state as exposed to callers (no selection field). */
export interface LoadedState {
	version: 4;
	proactiveThreshold?: number;
	updatedAt: string;
}

export type MigrationOutcome =
	| "missing"
	| "already-v4"
	| "migrated"
	| "imported"
	| "superseded"
	| "import-failed"
	| "quarantined";

export interface LoadedSelection {
	state: LoadedState;
	/**
	 * A v3 selection that is not yet safely imported. Present when the import
	 * was deferred (no cwd), failed (settings write error), or superseded by an
	 * existing qi setting. Callers may use it as a volatile fallback; it is
	 * never persisted again.
	 */
	legacySelection?: ModelRef;
	migratedFrom?: 1 | 2 | 3;
	importOutcome?: "imported" | "superseded" | "deferred" | "failed";
	/** Set when the file existed but was unreadable/invalid, or an import failed. */
	problem?: string;
}

export interface LoadOptions {
	/** Required to import a v3 selection into qi's settings. */
	cwd?: string;
	/** Injectable settings writer for tests. */
	writer?: HostSettingsWriter;
}

interface LoadOutcome extends LoadedSelection {
	status: MigrationOutcome;
}

/** Deterministic timestamp for an empty state, so repeated loads are identical. */
const EMPTY_UPDATED_AT = new Date(0).toISOString();

function emptyState(): LoadedState {
	return { version: STATE_VERSION, updatedAt: EMPTY_UPDATED_AT };
}

export function getStatePath(): string {
	return join(getAgentDir(), "extensions", "qi-compact-summariser", "state.json");
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSelection(value: unknown): ModelRef | null | undefined {
	if (value === null) return null;
	if (!isRecord(value)) return undefined;
	const { provider, modelId } = value;
	if (typeof provider !== "string" || provider.length === 0) return undefined;
	if (typeof modelId !== "string" || modelId.length === 0) return undefined;
	return { provider, modelId };
}

function parseThreshold(value: unknown): number | undefined | false {
	if (value === undefined) return undefined;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return false;
}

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

function serialize(state: PersistedStateV4): string {
	return `${JSON.stringify(state, null, "\t")}\n`;
}

function toLoaded(state: PersistedStateV4): LoadedState {
	return {
		version: 4,
		...(state.proactiveThreshold === undefined ? {} : { proactiveThreshold: state.proactiveThreshold }),
		updatedAt: state.updatedAt,
	};
}

async function quarantine(path: string, reason: string): Promise<string> {
	const target = `${path}.corrupt-${Date.now()}`;
	try {
		await rename(path, target);
		return `${reason}; moved it to ${target}`;
	} catch {
		return `${reason}; could not move it aside, ignoring it`;
	}
}

async function backupOnce(backup: string, raw: string): Promise<void> {
	if (await fileExists(backup)) return;
	await writeTextAtomic(backup, raw);
}

/** Parse a validated v3 document into the values the v4 step needs. */
function parseV3(raw: unknown): { selection: ModelRef | null; threshold?: number; updatedAt: string } {
	if (!isRecord(raw) || raw.version !== 3) {
		throw new Error("not a version 3 state document");
	}
	const selection = parseSelection(raw.selection);
	if (selection === undefined) {
		throw new Error("selection must be { provider, modelId } or null");
	}
	if (typeof raw.updatedAt !== "string") {
		throw new Error("updatedAt must be a string");
	}
	const proactiveThreshold = parseThreshold(raw.proactiveThreshold);
	if (proactiveThreshold === false) {
		throw new Error("proactiveThreshold must be a finite number");
	}
	return { selection, threshold: proactiveThreshold, updatedAt: raw.updatedAt };
}

/**
 * v3 -> v4, including the one authorized automatic settings write
 * (R-SUMMODEL-031). A selection is only discarded after it has either been
 * imported successfully or been superseded by an existing qi setting.
 */
async function migrateV3ToV4(
	path: string,
	raw: string,
	values: { selection: ModelRef | null; threshold?: number; updatedAt: string },
	options: LoadOptions,
	migratedFrom?: 1 | 2,
): Promise<LoadOutcome> {
	const next: PersistedStateV4 = {
		version: 4,
		selection: null,
		...(values.threshold === undefined ? {} : { proactiveThreshold: values.threshold }),
		updatedAt: values.updatedAt,
	};
	const base: LoadedSelection = {
		state: toLoaded(next),
		...(migratedFrom === undefined ? {} : { migratedFrom }),
	};

	const commit = async (
		outcome: MigrationOutcome,
		importOutcome: LoadedSelection["importOutcome"],
		legacySelection?: ModelRef,
	): Promise<LoadOutcome> => {
		try {
			// The original bytes are kept under the version they actually were.
			// A chained v1/v2 file already gets its own backup here.
			await backupOnce(`${path}.v${migratedFrom ?? 3}.bak`, raw);
			await writeTextAtomic(path, serialize(next));
			return {
				...base,
				status: outcome,
				...(importOutcome ? { importOutcome } : {}),
				...(legacySelection ? { legacySelection } : {}),
			};
		} catch (error) {
			return {
				...base,
				status: outcome,
				...(importOutcome ? { importOutcome } : {}),
				...(legacySelection ? { legacySelection } : {}),
				problem: `Migrated ${path} in memory but could not persist it: ${describeError(error)}`,
			};
		}
	};

	if (!values.selection) {
		return commit("migrated", "imported");
	}

	// Without a cwd the import cannot touch qi's settings. Leave the file as it
	// was (no data loss) and expose the selection as a volatile fallback.
	if (!options.cwd) {
		return {
			...base,
			status: "migrated",
			importOutcome: "deferred",
			legacySelection: values.selection,
		};
	}

	const hostRef = readHostCompactionModel({ cwd: options.cwd });
	if (hostRef) {
		// Never overwrite an existing user setting.
		return commit("superseded", "superseded");
	}

	const written = await writeHostCompactionModel({ cwd: options.cwd }, values.selection, options.writer);
	if (!written.ok) {
		return {
			...base,
			status: "import-failed",
			importOutcome: "failed",
			legacySelection: values.selection,
			problem: `Could not import the version 3 selection (${values.selection.provider}/${values.selection.modelId}) into qi's compaction model: ${written.error}. The selection is used for this session and the import will be retried on the next load.`,
		};
	}
	return commit("imported", "imported");
}

async function loadStateAt(path: string, options: LoadOptions): Promise<LoadOutcome> {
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

	// Chain v1/v2 into a v3 value, keeping the original bytes as that hop's
	// backup, then run the single v3 -> v4 import step.
	if (parsed.version === 1 || parsed.version === 2) {
		let v3: PersistedStateV3;
		const from = parsed.version;
		try {
			v3 = parsed.version === 1 ? migrateV2ToV3(migrateV1ToV2(parsed)) : migrateV2ToV3(parsed);
		} catch (error) {
			return {
				state: emptyState(),
				problem: await quarantine(path, `Ignoring ${path}: ${describeError(error)}`),
				status: "quarantined",
			};
		}
		return migrateV3ToV4(
			path,
			raw,
			{ selection: v3.selection, threshold: v3.proactiveThreshold, updatedAt: v3.updatedAt },
			options,
			from,
		);
	}

	if (parsed.version === 3) {
		let values: ReturnType<typeof parseV3>;
		try {
			values = parseV3(parsed);
		} catch (error) {
			return {
				state: emptyState(),
				problem: await quarantine(path, `Ignoring ${path}: ${describeError(error)}`),
				status: "quarantined",
			};
		}
		return migrateV3ToV4(path, raw, values, options);
	}

	if (parsed.version !== STATE_VERSION) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: unsupported version ${String(parsed.version)}`),
			status: "quarantined",
		};
	}

	// v4 is strict: nothing but a null selection is accepted.
	if (parsed.selection !== null) {
		return {
			state: emptyState(),
			problem: await quarantine(path, `Ignoring ${path}: version 4 selection must be null`),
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
			version: 4,
			...(proactiveThreshold === undefined ? {} : { proactiveThreshold }),
			updatedAt: parsed.updatedAt,
		},
		status: "already-v4",
	};
}

/**
 * Read persisted state, performing the lazy v3 -> v4 import when `cwd` is
 * supplied. Without a cwd a v3 selection is deferred (never written to qi
 * settings from a context that cannot resolve them).
 */
export async function loadSelection(options: LoadOptions = {}): Promise<LoadedSelection> {
	const { status: _status, ...loaded } = await loadStateAt(getStatePath(), options);
	return loaded;
}

/** Remove the extension's state file. Used only for migration cleanup/tests. */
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
export async function runStateMigration(
	path: string,
	options: LoadOptions = {},
): Promise<{ outcome: MigrationOutcome; detail?: string }> {
	const loaded = await loadStateAt(path, options);
	return {
		outcome: loaded.status,
		...(loaded.problem ? { detail: loaded.problem } : {}),
	};
}
