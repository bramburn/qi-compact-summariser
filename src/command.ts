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
	type Candidate,
	collectCandidates,
	describeCandidate,
	filterCandidates,
	formatTokens,
	MAX_PICKER_OPTIONS,
	summaryBudget,
} from "./candidates.ts";
import { clearSelection, loadSelection, saveSelection } from "./config.ts";
import { COMPACT_MODEL_ENV, findModel, refToString, type Selection } from "./resolve.ts";
import type { SummariserSession } from "./session.ts";

const SUBCOMMANDS = ["status", "list", "clear", "reset", "test", "help"] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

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
		return session.candidates.slice(0, MAX_PICKER_OPTIONS).map((candidate) => ({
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

	const matches = filterCandidates(session.candidates, query).slice(0, MAX_PICKER_OPTIONS);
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

async function openPicker(
	ctx: ExtensionCommandContext,
	session: SummariserSession,
	candidates: Candidate[],
): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		notify(
			ctx,
			`${candidates.length} model(s) available. Run this in the TUI to pick one, or set ${COMPACT_MODEL_ENV}=<provider>/<modelId>.`,
			"info",
		);
		return;
	}

	const visible = candidates.slice(0, MAX_PICKER_OPTIONS);
	const byOption = new Map<string, Candidate>();
	const options: string[] = [];
	for (const candidate of visible) {
		const option = `${candidate.ref} — ${candidate.detail}`;
		byOption.set(option, candidate);
		options.push(option);
	}

	const chosen = await ctx.ui.select(`Compaction summariser model (${visible.length})`, options);
	if (!chosen) return;
	const picked = byOption.get(chosen);
	if (!picked) return;
	await selectCandidate(ctx, session, picked);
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

		if (matches.length <= 8) {
			await openPicker(ctx, session, matches);
			return;
		}

		notify(
			ctx,
			[
				`${matches.length} models match "${input}":`,
				...matches.slice(0, 5).map((candidate) => describeCandidate(candidate)),
				`Refine the query or run /compact-model to browse all ${candidates.length}.`,
			].join("\n"),
			"info",
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `/compact-model failed: ${message}`, "error");
	}
}
