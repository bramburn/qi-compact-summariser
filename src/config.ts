/**
 * Persisted selection state for the compaction summariser model.
 *
 * The state lives in an extension-owned file, never in qi's settings schema, so
 * installing or removing this extension never requires a settings migration.
 */

import { join } from "node:path";
import { getAgentDir } from "@bramburn/qi-coding-agent";
import { deleteFile, fileExists, readTextIfExists, writeTextAtomic } from "./storage.ts";

export const STATE_VERSION = 1;

export interface SelectionState {
	version: number;
	provider: string | null;
	modelId: string | null;
	selectedAt: string | null;
}

export interface LoadedSelection {
	state: SelectionState;
	/** Set when a state file exists but could not be used. Never throws. */
	problem?: string;
}

function emptyState(): SelectionState {
	return { version: STATE_VERSION, provider: null, modelId: null, selectedAt: null };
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

/**
 * Read the persisted selection.
 *
 * Every failure mode (missing file, unreadable file, malformed JSON, unknown
 * version, wrong field types) degrades to "no selection". A broken state file
 * must never break compaction.
 */
export async function loadSelection(): Promise<LoadedSelection> {
	const path = getStatePath();

	let raw: string | undefined;
	try {
		raw = await readTextIfExists(path);
	} catch (error) {
		return { state: emptyState(), problem: `Could not read ${path}: ${describeError(error)}` };
	}
	if (raw === undefined) {
		return { state: emptyState() };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { state: emptyState(), problem: `Could not parse ${path} as JSON` };
	}

	if (!isRecord(parsed)) {
		return { state: emptyState(), problem: `Ignoring ${path}: expected a JSON object` };
	}
	if (parsed.version !== STATE_VERSION) {
		return { state: emptyState(), problem: `Ignoring ${path}: unsupported version ${String(parsed.version)}` };
	}
	const { provider, modelId, selectedAt } = parsed;
	if (provider !== null && typeof provider !== "string") {
		return { state: emptyState(), problem: `Ignoring ${path}: provider must be a string or null` };
	}
	if (modelId !== null && typeof modelId !== "string") {
		return { state: emptyState(), problem: `Ignoring ${path}: modelId must be a string or null` };
	}
	if (selectedAt !== null && typeof selectedAt !== "string") {
		return { state: emptyState(), problem: `Ignoring ${path}: selectedAt must be a string or null` };
	}
	if (provider === null || modelId === null) {
		return { state: emptyState() };
	}

	return { state: { version: STATE_VERSION, provider, modelId, selectedAt } };
}

/** Persist a selection atomically through a sibling temp file and rename. */
export async function saveSelection(provider: string, modelId: string): Promise<void> {
	const path = getStatePath();
	const state: SelectionState = {
		version: STATE_VERSION,
		provider,
		modelId,
		selectedAt: new Date().toISOString(),
	};
	await writeTextAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

export async function clearSelection(): Promise<void> {
	const path = getStatePath();
	if (await fileExists(path)) {
		await deleteFile(path);
	}
}
