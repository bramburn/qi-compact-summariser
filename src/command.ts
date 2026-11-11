/**
 * `/compact-model` command.
 *
 * Grammar:
 *   (empty) | list      open the model picker (largest output budget first)
 *   status              report the effective selection and its source
 *   clear | reset       drop the selection and fall back to the session model
 *   test                issue one tiny request through the selected model
 *   <query>             fuzzy-filter candidates; a unique match is selected
 *                       directly, otherwise the picker opens
 */

import type { Api, AssistantMessage, Model } from "@bramburn/qi-ai";
import type { ExtensionCommandContext, ExtensionContext } from "@bramburn/qi-coding-agent";
import {
	buildSelectOptions,
	type Candidate,
	collectCandidates,
	describeCandidate,
	filterCandidates,
	formatTokens,
	PICKER_VIEWPORT_ROWS,
	summaryBudget,
} from "./candidates.ts";
import { clearSelection, loadSelection, saveSelection } from "./config.ts";
import { ModelPickerComponent } from "./picker.ts";
import { COMPACT_MODEL_ENV, findModel, refToString, type Selection } from "./resolve.ts";
import type { SummariserSession } from "./session.ts";

const SUBCOMMANDS = ["status", "list", "clear", "reset", "test", "help"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

/** Inline preview size for a query that matches more models than the picker shows at once. */
const MAX_PREVIEW_LINES = 5;
/** Argument-completion cap; separate from the picker so the two limits can diverge. */
const MAX_COMPLETIONS = 300;
/** A typed query up to one picker viewport opens the picker directly. */
const MAX_INLINE_MATCHES_FOR_PICKER = PICKER_VIEWPORT_ROWS;

function isSubcommand(value: string): value is Subcommand {
	return (SUBCOMMANDS as readonly string[]).includes(value);
}

export function usage(): string {
	return [
		"/compact-model [query]   pick the model that summarises compaction context",
		"/compact-model status    show the effective selection and its source",
		"/compact-model list      browse candidates",
		"/compact-model clear     fall back to the session model",
		"/compact-model test      send one tiny request through the selected model",
	].join("\n");
}

/** Argument completions for the TUI autocomplete popup. */
export function getArgumentCompletions(
	prefix: string,
	session: SummariserSession,
): { value: string; label: string; description?: string }[] | null {
	const query = prefix.trim();
	if (query.length === 0) {
		return session.candidates.slice(0, MAX_COMPLETIONS).map((candidate) => ({
			value: candidate.ref,
			label: candidate.ref,
			description: candidate.detail,
		}));
	}

	if (!query.includes("/") && !query.includes(" ")) {
		const commands = SUBCOMMANDS.filter((command) => command.startsWith(query)).map((command) => ({
			value: command,
			label: command,
			description: "subcommand",
		}));
		if (commands.length > 0) return commands;
	}

	// Completions and the picker both route through `filterCandidates`, so they
	// rank identically. test/command.test.ts pins this invariant.
	const matches = filterCandidates(session.candidates, query).slice(0, MAX_COMPLETIONS);
	if (matches.length === 0) return null;
	return matches.map((candidate) => ({
		value: candidate.ref,
		label: candidate.ref,
		description: candidate.detail,
	}));
}

function notify(ctx: ExtensionContext, message: string, type?: "info" | "warning" | "error"): void {
	ctx.ui.notify(message, type);
}

function refreshCandidates(ctx: ExtensionContext, session: SummariserSession): Candidate[] {
	session.registry = ctx.modelRegistry;
	session.candidates = collectCandidates(ctx.modelRegistry);
	return session.candidates;
}

function resolveCurrent(
	ctx: ExtensionContext,
	session: SummariserSession,
	state: { provider: string | null; modelId: string | null },
): { model: Model<Api>; selection: Selection } | undefined {
	const attempts = [];
	if (session.selection) {
		attempts.push({ source: "session" as const, raw: refToString(session.selection), ...session.selection });
	}
	const env = process.env[COMPACT_MODEL_ENV]?.trim();
	if (env) {
		const separator = env.indexOf("/");
		attempts.push(
			separator > 0
				? { source: "env" as const, raw: env, provider: env.slice(0, separator), modelId: env.slice(separator + 1) }
				: { source: "env" as const, raw: env, modelId: env },
		);
	}
	if (state.provider && state.modelId) {
		attempts.push({
			source: "state" as const,
			raw: `${state.provider}/${state.modelId}`,
			provider: state.provider,
			modelId: state.modelId,
		});
	}

	for (const attempt of attempts) {
		const model = findModel(ctx.modelRegistry, attempt);
		if (model) {
			return { model, selection: { source: attempt.source, provider: model.provider, modelId: model.id } };
		}
	}
	return undefined;
}

/**
 * Open the model picker. Strategy is chosen at build time from what the host UI
 * actually offers (see specs/adr/0003-picker-search-strategy.md):
 *
 * A - host select supports a filter/search option; we pass per-option search text.
 * B - host exposes a custom-component slot; we render ModelPickerComponent.
 * C - neither; two-level provider -> model drill-down over plain `select`.
 *
 * All three reach every candidate. C needs at most two selections; A and B need one
 * plus typing. Selection is always resolved by INDEX into the filtered array, never
 * by matching a rendered label, because labels are not unique.
 */
async function openPicker(
	ctx: ExtensionCommandContext,
	session: SummariserSession,
	candidates: Candidate[],
): Promise<void> {
	if (candidates.length === 0) {
		notify(ctx, "No models are available. Configure a provider first.", "warning");
		return;
	}

	if (!ctx.hasUI || ctx.mode !== "tui") {
		notify(
			ctx,
			`${candidates.length} model(s) available. Run this in the TUI to pick one, or set ${COMPACT_MODEL_ENV}=<provider>/<modelId>.`,
			"info",
		);
		return;
	}

	// STRATEGY B - the host exposes `ctx.ui.custom` in TUI mode (ADR-0003).
	if (typeof ctx.ui.custom === "function") {
		try {
			const picked = await runModelPicker(ctx, candidates);
			if (!picked) return;
			await selectCandidate(ctx, session, picked);
			return;
		} catch {
			// A custom-component failure must not block selection; fall through to the
			// plain-select drill-down, which needs only `ctx.ui.select`.
		}
	}

	// STRATEGY C - guaranteed floor, always compiled and unit-tested.
	await openDrillDownPicker(ctx, session, candidates);
}

/** Render the searchable picker through the host custom-component slot. */
async function runModelPicker(ctx: ExtensionCommandContext, candidates: Candidate[]): Promise<Candidate | undefined> {
	return ctx.ui.custom<Candidate | undefined>((_tui, _theme, _keybindings, done) => {
		return new ModelPickerComponent({ all: candidates, done });
	});
}

/**
 * Two-level drill-down: provider, then model. Needs only `ctx.ui.select`, so it
 * works on every host version. Every candidate is reachable in at most two
 * selections. The provider step reports how many models it holds and its largest
 * output budget, because output budget is the number that decides whether a
 * summary truncates.
 */
export async function openDrillDownPicker(
	ctx: ExtensionCommandContext,
	session: SummariserSession,
	candidates: Candidate[],
): Promise<void> {
	const providers = [...new Set(candidates.map((candidate) => candidate.provider))].sort((a, b) => a.localeCompare(b));
	const providerLabels = providers.map((provider) => {
		const group = candidates.filter((candidate) => candidate.provider === provider);
		const largest = group.reduce((max, candidate) => Math.max(max, candidate.maxTokens), 0);
		return `${provider} — ${group.length} model(s), up to out ${formatTokens(largest)}`;
	});

	const chosenProviderLabel = await ctx.ui.select(
		`Compaction summariser provider (${providers.length}) — or refine with /compact-model <query>`,
		providerLabels,
	);
	if (chosenProviderLabel === undefined) return;
	const providerIndex = providerLabels.indexOf(chosenProviderLabel);
	const provider = providers[providerIndex];
	if (provider === undefined) return;
	const group = candidates.filter((candidate) => candidate.provider === provider);
	await pickWithinGroup(ctx, session, group);
}

/**
 * Pick inside one provider. Groups longer than PICKER_VIEWPORT_ROWS are paged
 * rather than truncated, so a large catalog is still fully reachable.
 */
async function pickWithinGroup(
	ctx: ExtensionCommandContext,
	session: SummariserSession,
	group: Candidate[],
): Promise<void> {
	if (group.length === 0) return;

	const options = buildSelectOptions(group);
	if (group.length <= PICKER_VIEWPORT_ROWS) {
		const chosen = await ctx.ui.select(
			`Compaction summariser model — ${group[0]!.provider} (${group.length})`,
			options.map((option) => option.label),
		);
		if (chosen === undefined) return;
		const picked = options.find((option) => option.label === chosen)?.candidate;
		if (!picked) return;
		await selectCandidate(ctx, session, picked);
		return;
	}

	// Paged: page headers first, then the page's models.
	const pageCount = Math.ceil(group.length / PICKER_VIEWPORT_ROWS);
	const pageLabels = Array.from({ length: pageCount }, (_, index) => {
		const start = index * PICKER_VIEWPORT_ROWS;
		const slice = group.slice(start, start + PICKER_VIEWPORT_ROWS);
		const range = `${formatTokens(slice[slice.length - 1]!.maxTokens)}–${formatTokens(slice[0]!.maxTokens)}`;
		return `Page ${index + 1}/${pageCount} — out ${range}`;
	});

	const chosenPage = await ctx.ui.select(
		`Compaction summariser model — ${group[0]!.provider} (${group.length}, ${pageCount} pages)`,
		pageLabels,
	);
	if (chosenPage === undefined) return;
	const pageIndex = pageLabels.indexOf(chosenPage);
	if (pageIndex < 0) return;
	const start = pageIndex * PICKER_VIEWPORT_ROWS;
	const slice = group.slice(start, start + PICKER_VIEWPORT_ROWS);
	await pickWithinGroup(ctx, session, slice);
}

async function selectCandidate(ctx: ExtensionContext, session: SummariserSession, candidate: Candidate): Promise<void> {
	const current = ctx.model;
	if (current && current.provider === candidate.provider && current.id === candidate.modelId) {
		session.selection = { provider: candidate.provider, modelId: candidate.modelId };
		await clearSelection();
		notify(
			ctx,
			`${candidate.ref} is the session model. Selection cleared; compaction keeps using the session model.`,
			"info",
		);
		return;
	}

	const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
	if (!model) {
		notify(ctx, `Model ${candidate.ref} is no longer in the registry.`, "warning");
		return;
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) {
		notify(
			ctx,
			`Cannot use ${candidate.ref} for summarisation: ${auth.error}. Configure auth for "${candidate.provider}" first.`,
			"warning",
		);
		return;
	}

	session.selection = { provider: candidate.provider, modelId: candidate.modelId };
	try {
		await saveSelection(candidate.provider, candidate.modelId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `Selected ${candidate.ref} for this session, but could not persist it: ${message}`, "warning");
		return;
	}

	const budget = summaryBudget(model, {});
	const warning =
		current && model.maxTokens <= current.maxTokens
			? ` Warning: its output budget (${formatTokens(model.maxTokens)}) does not exceed the session model's (${formatTokens(current.maxTokens)}).`
			: "";
	notify(
		ctx,
		`Compaction summariser: ${candidate.ref} (ctx ${formatTokens(model.contextWindow)}, out ${formatTokens(model.maxTokens)}, budget ${budget}).${warning}`,
		"info",
	);
}

async function runStatus(ctx: ExtensionContext, session: SummariserSession): Promise<void> {
	const loaded = await loadSelection();
	if (loaded.problem) notify(ctx, loaded.problem, "warning");
	const state = loaded.state;
	const resolved = resolveCurrent(ctx, session, state);

	if (!resolved) {
		const configured =
			state.provider && state.modelId ? ` (persisted ${state.provider}/${state.modelId} is unavailable)` : "";
		notify(ctx, `Compaction summariser: none configured${configured}. Compaction uses the session model.`, "info");
		return;
	}

	const { model, selection } = resolved;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	const authLabel = auth.ok ? "auth ok" : `no auth (${auth.error})`;
	const budget = summaryBudget(model, {});
	notify(
		ctx,
		`Compaction summariser: ${refToString(selection)} [${selection.source}] — ctx ${formatTokens(model.contextWindow)}, out ${formatTokens(model.maxTokens)}, summary budget ${budget}, ${authLabel}, ${model.api}`,
		auth.ok ? "info" : "warning",
	);
}

async function runTest(ctx: ExtensionCommandContext, session: SummariserSession): Promise<void> {
	if (!ctx.isIdle()) {
		notify(ctx, "Cannot test the summariser model while the agent is streaming.", "warning");
		return;
	}
	const loaded = await loadSelection();
	const resolved = resolveCurrent(ctx, session, loaded.state);
	if (!resolved) {
		notify(ctx, "No summariser model selected. Run /compact-model first.", "warning");
		return;
	}

	const { model } = resolved;
	const started = Date.now();
	let response: AssistantMessage;
	try {
		response = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: "You summarise conversations. Reply with one short sentence.",
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "Summarise this in one sentence: the user asked to fix a failing test, the assistant found an off-by-one error.",
							},
						],
						timestamp: Date.now(),
					},
				],
			},
			{ maxTokens: 64 },
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `Summariser test failed for ${refToString(resolved.selection)}: ${message}`, "warning");
		return;
	}

	const elapsed = Date.now() - started;
	const usage = response.usage;
	const tokens = usage ? `in ${usage.input}, out ${usage.output}` : "usage unavailable";
	if (response.stopReason === "error") {
		notify(
			ctx,
			`Summariser test failed for ${refToString(resolved.selection)}: ${response.errorMessage ?? "unknown error"} (${elapsed}ms)`,
			"warning",
		);
		return;
	}
	if (response.stopReason === "length") {
		notify(
			ctx,
			`Summariser test: ${refToString(resolved.selection)} hit the token cap after ${elapsed}ms. Real summaries would truncate at this budget.`,
			"warning",
		);
		return;
	}
	notify(ctx, `Summariser test ok: ${refToString(resolved.selection)} responded in ${elapsed}ms (${tokens}).`, "info");
}

export async function handleCompactModelCommand(
	args: string,
	ctx: ExtensionCommandContext,
	session: SummariserSession,
): Promise<void> {
	try {
		const input = args.trim();
		const candidates = refreshCandidates(ctx, session);

		if (input.length === 0) {
			await openPicker(ctx, session, candidates);
			return;
		}

		if (isSubcommand(input)) {
			switch (input) {
				case "help":
					notify(ctx, usage(), "info");
					return;
				case "status":
					await runStatus(ctx, session);
					return;
				case "list":
					await openPicker(ctx, session, candidates);
					return;
				case "clear":
				case "reset": {
					session.selection = undefined;
					await clearSelection();
					notify(ctx, "Compaction summariser cleared. Compaction uses the session model.", "info");
					return;
				}
				case "test":
					await runTest(ctx, session);
					return;
			}
		}

		const matches = filterCandidates(candidates, input);
		if (matches.length === 0) {
			notify(ctx, `No model matches "${input}". Run /compact-model to browse.`, "warning");
			return;
		}
		if (matches.length === 1) {
			await selectCandidate(ctx, session, matches[0]!);
			return;
		}

		const exact = matches.find(
			(candidate) => candidate.ref === input || `${candidate.provider}/${candidate.modelId}` === input,
		);
		if (exact) {
			await selectCandidate(ctx, session, exact);
			return;
		}

		if (matches.length <= MAX_INLINE_MATCHES_FOR_PICKER) {
			await openPicker(ctx, session, matches);
			return;
		}

		notify(
			ctx,
			[
				`${matches.length} models match "${input}":`,
				...matches.slice(0, MAX_PREVIEW_LINES).map((candidate) => describeCandidate(candidate)),
				`Refine the query, or run /compact-model to browse all ${candidates.length} with search.`,
			].join("\n"),
			"info",
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `/compact-model failed: ${message}`, "error");
	}
}
