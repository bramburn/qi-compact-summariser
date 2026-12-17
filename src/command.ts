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
	findCandidate,
	formatTokens,
	PICKER_VIEWPORT_ROWS,
	summaryBudget,
	toCandidate,
} from "./candidates.ts";
import { describeSource, planSummariser, resolveEnvSelection } from "./effective.ts";
import { canUseHostModelPicker, openHostModelPicker } from "./host-picker.ts";
import { readHostCompactionModel, writeHostCompactionModel } from "./host-setting.ts";
import { ModelPickerComponent } from "./picker.ts";
import {
	isScaleDownSummariser,
	isUnsupportedScaleDownDirect,
	resolveScaleDownBudget,
	resolveScaleDownGatewayChunkTokens,
	scaleDownRoute,
	unwrapScaleDownSummary,
} from "./providers/scaledown.ts";
import { COMPACT_MODEL_ENV, parseModelRef, refToString } from "./resolve.ts";
import {
	createScaleDownDirectTransport,
	resolveScaleDownApiKey,
	resolveScaleDownDirectMode,
	resolveScaleDownModelId,
	resolveScaleDownTimeoutMs,
	SCALEDOWN_API_BASE,
	SCALEDOWN_MAX_OUTPUT_TOKENS,
	SCALEDOWN_MODELS_PATH,
} from "./scaledown-direct.ts";
import type { SummariserSession } from "./session.ts";

const SUBCOMMANDS = ["status", "list", "host", "clear", "reset", "test", "help"] as const;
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
		"/compact-model host defer to qi's built-in compaction model",
		"/compact-model clear drop the extension selection",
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

/** A persistence failure is reported once per session (ADR-0007). */
function notifyPersistFailureOnce(ctx: ExtensionContext, session: SummariserSession, message: string): void {
	if (session.warnedPersist) return;
	session.warnedPersist = true;
	notify(ctx, message, "warning");
}

function refreshCandidates(ctx: ExtensionContext, session: SummariserSession): Candidate[] {
	session.registry = ctx.modelRegistry;
	session.candidates = collectCandidates(ctx.modelRegistry);
	return session.candidates;
}

/** Resolve qi's built-in ref through the same registry the extension uses. */
function resolveHostModel(ctx: ExtensionContext, hostRef: string): Model<Api> | undefined {
	const parsed = parseModelRef(hostRef);
	if (!parsed) return undefined;
	if (parsed.provider) return ctx.modelRegistry.find(parsed.provider, parsed.modelId);
	return ctx.modelRegistry.getAll().find((model) => model.id === parsed.modelId);
}

/** Result of one picker attempt. */
type PickOutcome<T> = { kind: "picked"; value: T } | { kind: "cancelled" } | { kind: "unavailable" };

/**
 * Open the model picker.
 *
 * B1 - qi's own `ModelSelectorComponent`, the same UI `/model` renders (default).
 * B2 - this extension's searchable list, used only when the host cannot supply B1.
 * C  - two-level provider -> model drill-down over plain `select`, the floor for hosts
 *      with no custom-component slot.
 *
 * A typed query pre-fills B1's search box exactly like `/model <query>`, and narrows
 * B2/C to the matching candidates. Selection is always resolved by identity or by index,
 * never by matching a rendered label, because labels are not unique.
 */
async function openPicker(
	ctx: ExtensionCommandContext,
	session: SummariserSession,
	candidates: Candidate[],
	initialQuery: string,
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

	// Synchronous gate: when the host cannot supply its own selector, fall through
	// without yielding so the fallback picker still opens in the same tick.
	if (canUseHostModelPicker(ctx)) {
		const host = await pickWithHostSelector(ctx, initialQuery);
		if (host.kind === "cancelled") return;
		if (host.kind === "picked") {
			await selectCandidate(ctx, session, candidateFor(candidates, host.value));
			return;
		}
	}

	const local = await pickWithSearchableList(ctx, candidates);
	if (local.kind === "cancelled") return;
	if (local.kind === "picked") {
		await selectCandidate(ctx, session, local.value);
		return;
	}

	await openDrillDownPicker(ctx, session, candidates);
}

/** qi's `/model` selector, reused verbatim. `unavailable` when the host cannot supply it. */
async function pickWithHostSelector(
	ctx: ExtensionCommandContext,
	initialQuery: string,
): Promise<PickOutcome<Model<Api>>> {
	try {
		const model = await openHostModelPicker(ctx, initialQuery);
		return model ? { kind: "picked", value: model } : { kind: "cancelled" };
	} catch {
		return { kind: "unavailable" };
	}
}

/** Extension-rendered searchable list; the fallback when the host selector is unreachable. */
async function pickWithSearchableList(
	ctx: ExtensionCommandContext,
	candidates: Candidate[],
): Promise<PickOutcome<Candidate>> {
	if (typeof ctx.ui.custom !== "function") return { kind: "unavailable" };
	try {
		const picked = await ctx.ui.custom<Candidate | undefined>(
			(_tui, _theme, _keybindings, done) => new ModelPickerComponent({ all: candidates, done }),
		);
		return picked ? { kind: "picked", value: picked } : { kind: "cancelled" };
	} catch {
		return { kind: "unavailable" };
	}
}

/**
 * Map a host-selected model back onto a candidate. The host selector lists available
 * models, normally a subset of `candidates`; anything it returns that is not in the list
 * is converted on the spot so the selection path stays identical.
 */
function candidateFor(candidates: Candidate[], model: Model<Api>): Candidate {
	return findCandidate(candidates, model.provider, model.id) ?? toCandidate(model);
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

function findScaleDownGatewayRef(ctx: ExtensionContext, session: SummariserSession): string | undefined {
	for (const candidate of session.candidates) {
		const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
		if (model && isScaleDownSummariser(model) && !isUnsupportedScaleDownDirect(model)) {
			return `${model.provider}/${model.id}`;
		}
	}
	return undefined;
}

async function selectCandidate(ctx: ExtensionContext, session: SummariserSession, candidate: Candidate): Promise<void> {
	const ref = `${candidate.provider}/${candidate.modelId}`;
	const current = ctx.model;
	if (current && current.provider === candidate.provider && current.id === candidate.modelId) {
		const cleared = await writeHostCompactionModel(ctx, undefined);
		session.selection = undefined;
		session.warnedOverride = false;
		if (!cleared.ok) {
			notify(ctx, `Could not clear qi's compaction model: ${cleared.error}. It may still apply.`, "warning");
			return;
		}
		notify(
			ctx,
			`${ref} is the session model. qi's compaction model was cleared; compaction uses each session's own model.`,
			"info",
		);
		return;
	}

	const model = ctx.modelRegistry.find(candidate.provider, candidate.modelId);
	if (!model) {
		notify(ctx, `Model ${ref} is no longer in the registry.`, "warning");
		return;
	}

	// ADR-0013: when a ScaleDown key resolves, the extension injects a
	// non-streaming direct transport, so a direct ref becomes usable. Without that
	// adapter a direct ref can only break the host's streaming path.
	let directEnabled = false;
	if (isScaleDownSummariser(model)) {
		const directKey = await resolveScaleDownApiKey(ctx.modelRegistry, model);
		directEnabled = resolveScaleDownDirectMode(model, directKey) === "direct";
		if (!directEnabled && isUnsupportedScaleDownDirect(model)) {
			const suggestion = findScaleDownGatewayRef(ctx, session) ?? "openrouter/scaledown/summarize";
			notify(
				ctx,
				`Cannot set ${ref}: ScaleDown's direct API rejects streaming requests, and qi always streams compaction (fails with HTTP 400). Use ${suggestion}, set SCALEDOWN_API_KEY and enable the direct adapter (QI_SCALEDOWN_DIRECT), or pick another model; qi settings were not changed.`,
				"warning",
			);
			return;
		}
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok && !directEnabled) {
		notify(
			ctx,
			`Cannot use ${ref} for summarisation: ${auth.error}. Configure auth for "${candidate.provider}" first.`,
			"warning",
		);
		return;
	}

	// Explicitly re-choosing a model clears its capability abstention so the
	// user can retry it after a provider-side fix (R-SUMMODEL-024).
	session.capabilityBlockedRefs.delete(candidate.ref);
	session.warnedCapability = false;
	session.warnedOverride = false;

	const written = await writeHostCompactionModel(ctx, { provider: candidate.provider, modelId: candidate.modelId });
	if (!written.ok) {
		// ADR-0010: never persist a selection again; keep it volatile so the
		// user's choice still works for this session.
		session.selection = { provider: candidate.provider, modelId: candidate.modelId };
		notifyPersistFailureOnce(
			ctx,
			session,
			`Could not write qi settings (${written.error}); using ${ref} for this session only.`,
		);
		return;
	}
	session.selection = undefined;

	const budget = summaryBudget(model, {});
	const warning =
		current && model.maxTokens <= current.maxTokens
			? ` Warning: its output budget (${formatTokens(model.maxTokens)}) does not exceed the session model's (${formatTokens(current.maxTokens)}).`
			: "";
	const directNote = directEnabled
		? " The direct ScaleDown route works only through this extension's non-streaming adapter; qi's own built-in compaction (which never runs the adapter) will fail on this ref because ScaleDown rejects streaming."
		: "";
	notify(
		ctx,
		`Compaction model set to ${ref} in qi settings (global) — applies to all sessions; running sessions pick it up after /reload or restart. Context ${formatTokens(model.contextWindow)}, out ${formatTokens(model.maxTokens)}, budget ${budget}.${warning}${directNote}`,
		"info",
	);
}

async function runStatus(ctx: ExtensionContext, session: SummariserSession): Promise<void> {
	const hostRef = readHostCompactionModel(ctx);
	const envRaw = process.env[COMPACT_MODEL_ENV]?.trim();
	const envResolved = resolveEnvSelection(ctx.modelRegistry, envRaw);
	const plan = planSummariser({ registry: ctx.modelRegistry, session, hostRef });
	const lines: string[] = [];
	let level: "info" | "warning" = "info";

	lines.push(`qi compaction model: ${hostRef ?? "none"} (persisted, global)`);
	if (hostRef) {
		const hostModel = resolveHostModel(ctx, hostRef);
		if (hostModel && isScaleDownSummariser(hostModel)) {
			const hostKey = await resolveScaleDownApiKey(ctx.modelRegistry, hostModel);
			if (isUnsupportedScaleDownDirect(hostModel) && resolveScaleDownDirectMode(hostModel, hostKey) !== "direct") {
				level = "warning";
				lines.push(
					"Warning: this ScaleDown model is on the direct API, which rejects streaming; compaction will use the session model instead. Set SCALEDOWN_API_KEY and enable the direct adapter (QI_SCALEDOWN_DIRECT), or prefer /compact-model openrouter/scaledown/summarize.",
				);
			}
		}
	}
	if (envRaw) {
		lines.push(`Environment override: ${envRaw}${envResolved ? "" : " (unresolvable)"}`);
	}
	if (session.selection) {
		lines.push(`Session-only fallback: ${refToString(session.selection)} (qi settings write failed; not persisted)`);
	}

	if (plan.kind === "use") {
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(plan.model);
		if (!auth.ok) level = "warning";
		lines.push(
			`Effective: ${plan.provider}/${plan.modelId} [${describeSource(plan.source)}] ${auth.ok ? "auth ok" : `no auth (${auth.error})`}`,
		);
		lines.push(
			isScaleDownSummariser(plan.model)
				? "Adapter: extension intercepts to shape the ScaleDown request (ADR-0009)."
				: "Adapter: not needed; the extension makes the host compaction call.",
		);
		if (isScaleDownSummariser(plan.model)) {
			const directKey = await resolveScaleDownApiKey(ctx.modelRegistry, plan.model);
			const directEnabled = resolveScaleDownDirectMode(plan.model, directKey) === "direct";
			const chunkTarget = resolveScaleDownGatewayChunkTokens(plan.model);
			if (directEnabled) {
				lines.push(
					`ScaleDown route: direct (${SCALEDOWN_API_BASE.replace("https://", "")}/v1, model ${resolveScaleDownModelId()}); chunk target ${chunkTarget} input tokens/chunk, per-request timeout ${resolveScaleDownTimeoutMs()}ms, output cap ${SCALEDOWN_MAX_OUTPUT_TOKENS} (hard maximum), auth: SCALEDOWN_API_KEY`,
				);
			} else if (scaleDownRoute(plan.model) === "gateway") {
				lines.push(
					`ScaleDown gateway chunk target: ${chunkTarget} input tokens/chunk (QI_SCALEDOWN_CHUNK_TOKENS to override); summarises only the active un-compacted working window.`,
				);
				level = "warning";
				lines.push(
					"Warning: ScaleDown reads only the LAST user message as input. The OpenRouter route sends one user message per host segment, so earlier segments can be dropped (confirmed live, ADR-0013 X2). Set SCALEDOWN_API_KEY to use the lossless direct route.",
				);
			}
		}
	} else if (hostRef) {
		lines.push(`Effective: ${hostRef} (qi built-in compaction)`);
		lines.push("Adapter: none; the host owns compaction (replayPrefix, host credentials).");
	} else {
		lines.push("Effective: session model (qi built-in compaction)");
	}

	lines.push(
		"Note: qi caches settings per session; a change applies to running sessions after /reload or restart. New sessions use it immediately.",
	);

	notify(ctx, lines.join("\n"), level);
}

async function runDirectScaleDownTest(
	ctx: ExtensionCommandContext,
	ref: string,
	label: string,
	apiKey: string,
): Promise<void> {
	const started = Date.now();
	try {
		const modelsResponse = await fetch(`${SCALEDOWN_API_BASE}${SCALEDOWN_MODELS_PATH}`, {
			headers: { "x-api-key": apiKey },
			signal: AbortSignal.timeout(20_000),
		});
		const modelsBody = await modelsResponse.text();
		let ids: string[] = [];
		try {
			const parsed = JSON.parse(modelsBody) as { data?: Array<{ id?: string }> };
			ids = (parsed.data ?? []).map((entry) => entry.id ?? "").filter(Boolean);
		} catch {
			ids = [];
		}
		notify(
			ctx,
			`ScaleDown models check: HTTP ${modelsResponse.status}; summarize ${ids.includes("summarize") ? "listed" : "not listed"}, summarize-1 ${ids.includes("summarize-1") ? "listed" : "not listed"}.`,
			modelsResponse.ok ? "info" : "warning",
		);
		if (!modelsResponse.ok) return;

		const transport = createScaleDownDirectTransport({ apiKey });
		const response = await transport({
			modelId: resolveScaleDownModelId(),
			instructions:
				"You summarise conversations. Use this EXACT format: ## Goal, then ## Progress with bullet points. Preserve exact file paths.",
			text: "The user asked to fix a failing test in src/a.ts. The assistant read src/a.ts and found an off-by-one error in the loop bound. The assistant edited the file and reran the test.",
			maxOutputTokens: 64,
			signal: AbortSignal.timeout(60_000),
		});
		const elapsed = Date.now() - started;
		let envelope: { latency_ms?: number; input_tokens?: number } | undefined;
		try {
			envelope = JSON.parse(response.envelopeText);
		} catch {
			envelope = undefined;
		}
		const unwrapped = unwrapScaleDownSummary(response.envelopeText, { allowPlainText: false });
		if (!unwrapped.ok) {
			notify(
				ctx,
				`Summariser test: ${ref} (${label}) responded, but the ScaleDown envelope was malformed (${unwrapped.reason}). Nothing was persisted.`,
				"warning",
			);
			return;
		}
		if (unwrapped.truncated) {
			notify(
				ctx,
				`Summariser test: ${ref} (${label}) hit ScaleDown's 4000-token output maximum and returned an incomplete summary. Nothing was persisted.`,
				"warning",
			);
			return;
		}
		const structured = /##\s*Goal/i.test(unwrapped.summary);
		notify(
			ctx,
			`Summariser test ok: ${ref} (${label}) — ScaleDown direct, model ${resolveScaleDownModelId()}, latency ${envelope?.latency_ms ?? elapsed}ms, input_tokens ${envelope?.input_tokens ?? response.promptTokens ?? 0}, envelope parsed, structured format ${structured ? "preserved" : "NOT preserved"}, summary ${unwrapped.summary.length} chars. Nothing was persisted.`,
			"info",
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `Summariser test failed for ${ref} (${label}): ${message}. Nothing was persisted.`, "warning");
	}
}

async function runTest(ctx: ExtensionCommandContext, session: SummariserSession): Promise<void> {
	if (!ctx.isIdle()) {
		notify(ctx, "Cannot test the summariser model while the agent is streaming.", "warning");
		return;
	}
	const hostRef = readHostCompactionModel(ctx);
	const plan = planSummariser({ registry: ctx.modelRegistry, session, hostRef });

	const target =
		plan.kind === "use"
			? {
					model: plan.model,
					ref: `${plan.provider}/${plan.modelId}`,
					label:
						plan.source === "env"
							? "QI_COMPACT_MODEL"
							: plan.source === "fallback"
								? "session-only fallback"
								: "qi compaction model (adapter)",
				}
			: hostRef
				? { model: resolveHostModel(ctx, hostRef), ref: hostRef, label: "qi compaction model" }
				: undefined;

	if (!target) {
		notify(
			ctx,
			"No summariser model selected. Run /compact-model first, or set compactionModel in qi's settings.",
			"warning",
		);
		return;
	}
	if (!target.model) {
		notify(ctx, `Effective summariser model ${target.ref} is not available in the registry.`, "warning");
		return;
	}

	const { model, ref, label } = target;
	const started = Date.now();
	const now = Date.now();
	const scaleDown = isScaleDownSummariser(model);
	if (scaleDown) {
		const directKey = await resolveScaleDownApiKey(ctx.modelRegistry, model);
		if (resolveScaleDownDirectMode(model, directKey) === "direct" && directKey) {
			await runDirectScaleDownTest(ctx, ref, label, directKey);
			return;
		}
		if (scaleDownRoute(model) === "direct") {
			notify(
				ctx,
				`${ref} is on ScaleDown's direct API, which rejects streaming requests; qi always streams compaction. The probe would fail with a bare 400. Set SCALEDOWN_API_KEY and enable the direct adapter (QI_SCALEDOWN_DIRECT), use the OpenRouter route (openrouter/scaledown/summarize), or pick another model.`,
				"warning",
			);
			return;
		}
	}
	let response: AssistantMessage;
	try {
		// ScaleDown accepts only a single user message, so its probe is plain text
		// and the envelope is unwrapped below. Other models get a tool call + tool
		// result pair, exactly like a real coding transcript: a summariser that
		// rejects tool messages fails here instead of at compaction time.
		const messages = scaleDown
			? [
					{
						role: "user" as const,
						content: [
							{
								type: "text" as const,
								text: "Summarise this in one sentence: the user asked to fix a failing test, the assistant read the file and found an off-by-one error.",
							},
						],
						timestamp: now,
					},
				]
			: [
					{
						role: "user" as const,
						content: [
							{
								type: "text" as const,
								text: "Summarise this in one sentence: the user asked to fix a failing test, the assistant read the file and found an off-by-one error.",
							},
						],
						timestamp: now,
					},
					{
						role: "assistant" as const,
						content: [
							{ type: "toolCall" as const, id: "probe-call", name: "read", arguments: { path: "probe.txt" } },
						],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse" as const,
						timestamp: now + 1,
					},
					{
						role: "toolResult" as const,
						toolCallId: "probe-call",
						toolName: "read",
						content: [{ type: "text" as const, text: "probe file contents" }],
						isError: false,
						timestamp: now + 2,
					},
				];
		response = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: "You summarise conversations. Reply with one short sentence.",
				messages,
			},
			{ maxTokens: scaleDown ? Math.min(64, resolveScaleDownBudget(model)) : 64 },
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notify(ctx, `Summariser test failed for ${ref} (${label}): ${message}`, "warning");
		return;
	}

	const elapsed = Date.now() - started;
	const usage = response.usage;
	const tokens = usage ? `in ${usage.input}, out ${usage.output}` : "usage unavailable";
	if (response.stopReason === "error") {
		notify(
			ctx,
			`Summariser test failed for ${ref} (${label}): ${response.errorMessage ?? "unknown error"} (${elapsed}ms)`,
			"warning",
		);
		return;
	}
	if (response.stopReason === "length") {
		notify(
			ctx,
			`Summariser test: ${ref} (${label}) hit the token cap after ${elapsed}ms. Real summaries would truncate at this budget.`,
			"warning",
		);
		return;
	}
	if (scaleDown) {
		const raw = response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		const unwrapped = unwrapScaleDownSummary(raw, { allowPlainText: scaleDownRoute(model) === "gateway" });
		if (!unwrapped.ok) {
			notify(
				ctx,
				`Summariser test: ${ref} (${label}) responded, but the ScaleDown envelope was malformed (${unwrapped.reason}).`,
				"warning",
			);
			return;
		}
		if (unwrapped.truncated) {
			notify(
				ctx,
				`Summariser test: ${ref} (${label}) hit the ScaleDown output cap and returned an incomplete summary.`,
				"warning",
			);
			return;
		}
		const budget = resolveScaleDownBudget(model);
		notify(
			ctx,
			`Summariser test ok: ${ref} (${label}) — ScaleDown ${scaleDownRoute(model)} route, budget ${budget} tokens, summary ${unwrapped.summary.length} chars, responded in ${elapsed}ms (${tokens}).`,
			"info",
		);
		return;
	}
	notify(ctx, `Summariser test ok: ${ref} (${label}) responded in ${elapsed}ms (${tokens}).`, "info");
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
			await openPicker(ctx, session, candidates, "");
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
					await openPicker(ctx, session, candidates, "");
					return;
				case "host":
				case "clear":
				case "reset": {
					session.selection = undefined;
					session.warnedOverride = false;
					const cleared = await writeHostCompactionModel(ctx, undefined);
					if (!cleared.ok) {
						notify(
							ctx,
							`Could not clear qi's compaction model: ${cleared.error}. It may still apply until you change it in qi's settings.`,
							"warning",
						);
						return;
					}
					notify(
						ctx,
						"qi's compaction model cleared. Compaction falls back to each session's own model (applies to all sessions; running sessions pick it up after /reload or restart).",
						"info",
					);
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
			await openPicker(ctx, session, matches, input);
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
