/**
 * Read the two compaction settings that shape the summariser call.
 *
 * `CompactionPreparation.settings` (the value the hook receives) carries only
 * `enabled` / `reserveTokens` / `keepRecentTokens`. The output budget and
 * thinking level live on the settings manager, which is not exposed to
 * extensions, so they are read from qi's settings files directly:
 *
 *   <agentDir>/settings.json        global
 *   <cwd>/.qi/settings.json         project (overrides global)
 *
 * Only `compaction.summaryMaxTokens` and `compaction.summaryThinking` are read.
 * Every failure degrades to `{}` so the host defaults apply, exactly as if the
 * extension were absent.
 */

import { join } from "node:path";
import type { ThinkingLevel } from "@bramburn/qi-ai";
import { CONFIG_DIR_NAME, getAgentDir } from "@bramburn/qi-coding-agent";
import { readTextIfExists } from "./storage.ts";

export interface SummariserSettings {
	summaryMaxTokens?: number;
	summaryThinking?: ThinkingLevel;
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const text = await readTextIfExists(path);
		if (text === undefined) return undefined;
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function extract(source: Record<string, unknown> | undefined, into: SummariserSettings): void {
	if (!source) return;
	const compaction = source.compaction;
	if (!isRecord(compaction)) return;

	const maxTokens = compaction.summaryMaxTokens;
	if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) {
		into.summaryMaxTokens = Math.floor(maxTokens);
	}

	const thinking = compaction.summaryThinking;
	if (typeof thinking === "string" && (THINKING_LEVELS as readonly string[]).includes(thinking)) {
		into.summaryThinking = thinking as ThinkingLevel;
	}
}

export async function loadSummariserSettings(cwd: string): Promise<SummariserSettings> {
	const settings: SummariserSettings = {};
	try {
		extract(await readJson(join(getAgentDir(), "settings.json")), settings);
	} catch {
		// getAgentDir() can throw only if the environment is unusable; ignore.
	}
	try {
		extract(await readJson(join(cwd, CONFIG_DIR_NAME, "settings.json")), settings);
	} catch {
		// Same: a broken project settings path must not break compaction.
	}
	return settings;
}
