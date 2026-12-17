/**
 * ScaleDown `summarize` adapter (R-SUMMODEL-026..029, ADR-0009).
 *
 * SOURCES OF TRUTH:
 * - https://docs.scaledown.ai/api-reference/summarize.md
 *   Direct API: only system + final user messages; tool roles => 400.
 *   `max_tokens` defaults to 1000 and larger values are capped at 1000.
 * - https://openrouter.ai/api/v1/models/scaledown/summarize/endpoints
 *   Gateway: `max_completion_tokens` 4000, context 1,000,000,
 *   `supported_parameters: ["max_tokens"]` only (no temperature/thinking).
 *
 * Response: the direct API returns a JSON string; the usable summary is its
 * parsed `summary` field, and the inner `finish_reason: "length"` is the
 * authoritative truncation signal even when the outer finish reason is "stop".
 * OpenRouter/Kilo strip the envelope and return plain markdown (W-39), so their
 * truncation signal is the outer finish reason, enforced by the host.
 *
 * This module is formatting and validation only: no chunking, no retry, no
 * direct provider call (R-SUMMODEL-006, as amended by ADR-0009).
 */

import type { SessionBeforeCompactEvent } from "@bramburn/qi-coding-agent";

/**
 * Direct-route hard cap. The docs list 4000 as both the default and the
 * maximum: larger `max_tokens` values are capped server-side
 * (https://docs.scaledown.ai/api-reference/summarize.md, ADR-0013).
 */
export const SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS = 4000;

/** Fallback when the registry does not advertise an output budget. */
const DEFAULT_OUTPUT_TOKENS = 4000;

export type ScaleDownRoute = "direct" | "gateway";

export interface ScaleDownModelLike {
	id: string;
	provider?: string;
	baseUrl?: string;
	maxTokens?: number;
	contextWindow?: number;
	samplingParams?: unknown;
}

/**
 * Gateway chunk target (ADR-0011). qi does not use `contextWindow - reserve` as
 * the chunk budget: `generateSummaryWithUsage()` computes
 * `budget = min(100_000, max(20_000, floor(contextWindow * 0.4)))` and skips
 * chunking when the preparation has fewer than two messages. Presenting a
 * ~48k-token chunk target therefore means shaping the window to
 * `chunkTokens / 0.4`. This is request shaping only: the extension never
 * chunks, retries, or calls a provider itself (R-SUMMODEL-006 as amended).
 */
export const SCALEDOWN_GATEWAY_CHUNK_TOKENS = 48_000;
export const SCALEDOWN_MIN_CHUNK_TOKENS = 16_000;
export const SCALEDOWN_CHUNK_ENV = "QI_SCALEDOWN_CHUNK_TOKENS";
export const SCALEDOWN_CHUNK_FLOOR_ENV = "QI_SCALEDOWN_CHUNK_FLOOR";
export const SCALEDOWN_DEFAULT_CHUNK_FLOOR = 16_000;

/** Host chunk-size fraction (qi 0.85.2, `generateSummaryWithUsage`). */
const HOST_CHUNK_FRACTION = 0.4;
/** Host ceiling/floor for a single chunk (qi 0.85.2). */
const HOST_MAX_CHUNK_TOKENS = 100_000;
const HOST_MIN_CHUNK_TOKENS = 20_000;
/** Character-based token estimate used by the host. */
const CHARS_PER_TOKEN_ESTIMATE = 4;

function advertisedWindow(model: ScaleDownModelLike): number {
	return typeof model.contextWindow === "number" && model.contextWindow > 0
		? Math.floor(model.contextWindow)
		: Number.POSITIVE_INFINITY;
}

/** The chunk budget the host would use for a given window (qi 0.85.2). */
export function hostChunkBudget(contextWindow: number): number {
	return Math.min(
		HOST_MAX_CHUNK_TOKENS,
		Math.max(HOST_MIN_CHUNK_TOKENS, Math.floor(contextWindow * HOST_CHUNK_FRACTION)),
	);
}

/**
 * Target input tokens per host chunk on a ScaleDown gateway route. Defaults to
 * 48000, honours `QI_SCALEDOWN_CHUNK_TOKENS`, and clamps to
 * `[16000, hostChunkBudget(registry window)]`. It never exceeds what the host
 * would itself allow for the advertised window.
 */
export function resolveScaleDownGatewayChunkTokens(
	model: ScaleDownModelLike,
	env: string | undefined = process.env[SCALEDOWN_CHUNK_ENV],
): number {
	const ceiling = Math.max(1, hostChunkBudget(advertisedWindow(model)));
	const floor = Math.min(SCALEDOWN_MIN_CHUNK_TOKENS, ceiling);
	const parsed = Number(env);
	const requested =
		typeof env === "string" && env.trim().length > 0 && Number.isFinite(parsed) && parsed > 0
			? Math.floor(parsed)
			: SCALEDOWN_GATEWAY_CHUNK_TOKENS;
	return Math.min(Math.max(requested, floor), ceiling);
}

/**
 * Adaptive chunk ladder (ADR-0013 WP-4). Descending `[start, floor(start/2),
 * floor]`, deduped and clamped to `[floor, start]`. Pure: no env reads, no I/O,
 * so it can be unit-tested directly. The default 48 000 start yields
 * `[48000, 24000, 16000]`.
 */
export function resolveChunkLadder(startTokens: number, floorTokens = SCALEDOWN_DEFAULT_CHUNK_FLOOR): number[] {
	const start = Math.max(1, Math.floor(startTokens));
	const floor = Math.min(Math.max(1, Math.floor(floorTokens)), start);
	const rungs = [start, Math.floor(start / 2), floor].filter((value) => value >= floor && value <= start);
	return [...new Set(rungs)].sort((a, b) => b - a);
}

/** Resolve the ladder floor, `QI_SCALEDOWN_CHUNK_FLOOR` clamped to [4000, 48000]. */
export function resolveChunkFloor(env: string | undefined = process.env[SCALEDOWN_CHUNK_FLOOR_ENV]): number {
	const parsed = Number(env);
	const requested =
		typeof env === "string" && env.trim().length > 0 && Number.isFinite(parsed) && parsed > 0
			? Math.floor(parsed)
			: SCALEDOWN_DEFAULT_CHUNK_FLOOR;
	return Math.min(Math.max(requested, 4_000), SCALEDOWN_GATEWAY_CHUNK_TOKENS);
}

/**
 * Shaped model for `compact()` on the gateway route. Only `contextWindow` is
 * lowered, and only enough that the host's `floor(window * 0.4)` equals the
 * chunk target. The registry window is never raised (ADR-0011 G2).
 */
export function shapeScaleDownGatewayModel<T extends ScaleDownModelLike>(
	model: T,
	env: string | undefined = process.env[SCALEDOWN_CHUNK_ENV],
): T {
	const chunkTokens = resolveScaleDownGatewayChunkTokens(model, env);
	const desiredWindow = Math.ceil((chunkTokens + 1) / HOST_CHUNK_FRACTION);
	const registryWindow = advertisedWindow(model);
	const contextWindow = Number.isFinite(registryWindow) ? Math.min(registryWindow, desiredWindow) : desiredWindow;
	return { ...model, contextWindow };
}

/**
 * True when the model is ScaleDown reached directly at `api.scaledown.ai`,
 * which rejects the streaming requests qi always sends for compaction (W-40).
 */
export function isUnsupportedScaleDownDirect(model: ScaleDownModelLike): boolean {
	return isScaleDownSummariser(model) && scaleDownRoute(model) === "direct";
}

/**
 * Split an oversized text into pieces of at most `maxChars`, preferring
 * newline boundaries. A single 100k-token tool result must not become an
 * unsplittable one-message chunk (ADR-0011).
 */
export function splitOversizedText(text: string, maxChars: number): string[] {
	const trimmed = text.trim();
	if (trimmed.length === 0) return [];
	const limit = Math.max(256, Math.floor(maxChars));
	if (trimmed.length <= limit) return [trimmed];
	const parts: string[] = [];
	let cursor = 0;
	while (cursor < trimmed.length) {
		if (trimmed.length - cursor <= limit) {
			const tail = trimmed.slice(cursor).trim();
			if (tail.length > 0) parts.push(tail);
			break;
		}
		const windowEnd = cursor + limit;
		const newlineAt = trimmed.lastIndexOf("\n", windowEnd);
		const cut = newlineAt > cursor + Math.floor(limit * 0.25) ? newlineAt + 1 : windowEnd;
		const slice = trimmed.slice(cursor, cut).trim();
		if (slice.length > 0) parts.push(slice);
		cursor = cut;
	}
	return parts;
}

/** Segment limit: half the chunk target, in characters (~24000 tokens at 48k). */
export function gatewaySegmentChars(chunkTokens: number): number {
	return Math.max(16_000, Math.floor((chunkTokens / 2) * CHARS_PER_TOKEN_ESTIMATE));
}

/**
 * ScaleDown detection. Matches direct models (`scaledown/summarize`), provider
 * ids, ScaleDown base URLs, and gateway ids that keep the vendor prefix
 * (`openrouter/scaledown/summarize-1`).
 */
export function isScaleDownSummariser(model: ScaleDownModelLike): boolean {
	const id = model.id.toLowerCase();
	const provider = (model.provider ?? "").toLowerCase();
	const base = (model.baseUrl ?? "").toLowerCase();
	const identity = provider.includes("scaledown") || base.includes("api.scaledown.ai") || id.includes("scaledown/");
	const name = id === "summarize" || id === "summarize-1" || /\/summarize(-1)?$/.test(id);
	return identity && name;
}

/**
 * Classify the route. Known gateways win over a generic provider id so a
 * `scaledown` provider pointed at OpenRouter is still treated as a gateway.
 */
export function scaleDownRoute(model: ScaleDownModelLike): ScaleDownRoute {
	const provider = (model.provider ?? "").toLowerCase();
	const base = (model.baseUrl ?? "").toLowerCase();
	if (base.includes("openrouter.ai") || base.includes("kilo") || provider.includes("openrouter")) {
		return "gateway";
	}
	if (base.includes("api.scaledown.ai") || provider.includes("scaledown")) return "direct";
	return "gateway";
}

/**
 * Route-aware output budget (ADR-0009). The registry value is an upper bound:
 * never raised here, only lowered for the direct route's documented hard cap.
 * Unknown gateways keep the advertised value and rely on inner-finish_reason
 * rejection.
 */
export function resolveScaleDownBudget(model: ScaleDownModelLike): number {
	const advertised =
		typeof model.maxTokens === "number" && model.maxTokens > 0 ? model.maxTokens : DEFAULT_OUTPUT_TOKENS;
	if (scaleDownRoute(model) === "direct") {
		return Math.min(advertised, SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS);
	}
	return advertised;
}

/**
 * Clone the model with a budget the route can honour. `samplingParams` is
 * cleared because gateway routes accept `max_tokens` only (ADR-0009).
 */
export function shapeScaleDownModel<T extends ScaleDownModelLike>(model: T): T {
	return {
		...model,
		maxTokens: resolveScaleDownBudget(model),
		samplingParams: undefined,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) {
		if (isRecord(content) && typeof content.text === "string") return content.text;
		return typeof content === "undefined" || content === null ? "" : "[unsupported content omitted]";
	}
	const parts: string[] = [];
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (part.type === "text" && typeof part.text === "string") {
			parts.push(part.text);
		} else if (part.type === "thinking") {
		} else if (part.type === "image") {
			parts.push("[image omitted]");
		} else {
			parts.push("[unsupported content omitted]");
		}
	}
	return parts.join("\n");
}

function toolCallLines(message: Record<string, unknown>): string[] {
	const lines: string[] = [];
	const fromContent = Array.isArray(message.content) ? message.content : [];
	for (const part of fromContent) {
		if (!isRecord(part) || part.type !== "toolCall") continue;
		const name = typeof part.name === "string" ? part.name : "unknown tool";
		const args = isRecord(part.arguments) ? JSON.stringify(part.arguments) : String(part.arguments ?? "{}");
		lines.push(`[assistant called ${name}]\n${args}`);
	}
	const legacy = Array.isArray(message.toolCalls) ? message.toolCalls : [];
	for (const call of legacy) {
		if (!isRecord(call)) continue;
		const name = typeof call.name === "string" ? call.name : "unknown tool";
		const args = isRecord(call.arguments) ? JSON.stringify(call.arguments) : String(call.arguments ?? "{}");
		lines.push(`[assistant called ${name}]\n${args}`);
	}
	return lines;
}

/**
 * Role-labelled plain-text rendering. Formatting only - no chunking
 * (R-SUMMODEL-006). Unknown shapes render as a marker instead of throwing, and
 * system messages are skipped because the host supplies the summariser prompt.
 */
export function flattenTranscript(messages: readonly unknown[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (!isRecord(message)) continue;
		const role = typeof message.role === "string" ? message.role : "unknown";
		if (role === "system") continue;
		if (role === "user") {
			const text = textOf(message.content);
			if (text.trim().length > 0) parts.push(`[user]\n${text}`);
		} else if (role === "assistant") {
			const text = textOf(message.content);
			if (text.trim().length > 0) parts.push(`[assistant]\n${text}`);
			parts.push(...toolCallLines(message));
		} else if (role === "toolResult" || role === "tool") {
			const name = typeof message.toolName === "string" ? message.toolName : "unknown";
			parts.push(`[tool result: ${name}]\n${textOf(message.content)}`);
		} else {
			const text = textOf(message.content ?? message.text);
			if (text.trim().length > 0) parts.push(`[${role}]\n${text}`);
		}
	}
	return parts.join("\n\n");
}

type Preparation = SessionBeforeCompactEvent["preparation"];
type HostMessage = Preparation["messagesToSummarize"][number];

function gatewayTextMessages(message: unknown): { role: "user" | "assistant"; text: string } | undefined {
	if (!isRecord(message)) return undefined;
	const role = typeof message.role === "string" ? message.role : "unknown";
	if (role === "system") return undefined;
	if (role === "assistant") {
		const parts: string[] = [];
		const text = textOf(message.content);
		if (text.trim().length > 0) parts.push(text);
		parts.push(...toolCallLines(message));
		const joined = parts.join("\n\n").trim();
		return joined.length > 0 ? { role: "assistant", text: joined } : undefined;
	}
	if (role === "toolResult" || role === "tool") {
		const text = textOf(message.content).trim();
		if (text.length === 0) return undefined;
		const name = typeof message.toolName === "string" ? message.toolName : "unknown";
		return { role: "user", text: `[tool result: ${name}]\n${text}` };
	}
	const text = textOf(message.content ?? message.text).trim();
	if (text.length === 0) return undefined;
	return { role: "user", text: role === "user" ? text : `[${role}]\n${text}` };
}

/**
 * Per-message flattening for the gateway route (ADR-0011): message count and
 * order are preserved so qi's chunker and split-and-retry engage
 * (`generateSummaryWithUsage()` skips chunking when `messages.length < 2`).
 * Tool calls and tool results are rendered as text inside plain user messages;
 * no `tool`/`toolResult` role and no `toolCall` block survives. Empty messages
 * are dropped, never merged. A message longer than `maxSegmentChars` is split on
 * newline boundaries into sequential `[part i/n]` messages so one giant tool
 * result cannot form an unsplittable chunk.
 */
export function flattenMessagesForGateway(
	messages: readonly unknown[],
	options: { maxSegmentChars?: number } = {},
): HostMessage[] {
	const limit = Math.max(256, Math.floor(options.maxSegmentChars ?? Number.POSITIVE_INFINITY));
	const flattened: HostMessage[] = [];
	for (const message of messages) {
		const rendered = gatewayTextMessages(message);
		if (!rendered) continue;
		const timestamp = isRecord(message) && typeof message.timestamp === "number" ? message.timestamp : Date.now();
		const segments =
			rendered.text.length <= limit
				? [rendered.text]
				: splitOversizedText(rendered.text, Math.max(256, limit - 20)).map(
						(part, index, all) => `[part ${index + 1}/${all.length}]\n${part}`,
					);
		for (const segment of segments) {
			flattened.push({
				role: "user",
				content: [{ type: "text", text: segment }],
				timestamp,
			} as unknown as HostMessage);
		}
	}
	return flattened;
}

export interface GatewayPreparation {
	preparation: Preparation;
	/** True when neither the history nor the turn prefix rendered any message. */
	empty: boolean;
	chunkTokens: number;
	segmentChars: number;
}

/**
 * Preserve preparation semantics (kept-entry id, split-turn prefix, tokens,
 * file ops) while replacing only the message arrays with their chunk-safe
 * gateway rendering. Returns a NEW preparation; the input is never mutated.
 * Unlike the direct route this keeps `isSplitTurn` and the turn prefix, because
 * the host is free to chunk both.
 */
export function shapeGatewayPreparation(
	preparation: Preparation,
	model: ScaleDownModelLike,
	env: string | undefined = process.env[SCALEDOWN_CHUNK_ENV],
): GatewayPreparation {
	const chunkTokens = resolveScaleDownGatewayChunkTokens(model, env);
	const segmentChars = gatewaySegmentChars(chunkTokens);
	const messages = flattenMessagesForGateway(preparation.messagesToSummarize, {
		maxSegmentChars: segmentChars,
	});
	const turnPrefixMessages = flattenMessagesForGateway(preparation.turnPrefixMessages, {
		maxSegmentChars: segmentChars,
	});
	return {
		preparation: {
			...preparation,
			messagesToSummarize: messages,
			turnPrefixMessages,
			previousSummary: normalizePreviousSummary(preparation.previousSummary),
		},
		empty: messages.length === 0 && turnPrefixMessages.length === 0,
		chunkTokens,
		segmentChars,
	};
}

/**
 * Shape the host preparation into one plain-text user message (DIRECT route
 * only; the gateway uses `shapePreparationForGateway`). Preserves
 * `firstKeptEntryId`, `tokensBefore`, `fileOps`, and `settings` because the host
 * uses them for the result and the appended file-operation block (ADR-0009 G1).
 *
 * Deliberately one message: `generateSummaryWithUsage()` does not chunk a
 * single message, so exactly one ScaleDown envelope is produced and its inner
 * truncation can be validated for the whole summary. The direct route is
 * blocked on qi builds that stream compaction (W-40), so in practice this shape
 * exists for the API contract and for a future non-streaming host.
 */
export function shapePreparationForPlainText(
	preparation: SessionBeforeCompactEvent["preparation"],
	flattened: string,
): SessionBeforeCompactEvent["preparation"] {
	const message = {
		role: "user" as const,
		content: [{ type: "text" as const, text: flattened }],
		timestamp: Date.now(),
	};
	return {
		...preparation,
		messagesToSummarize: [message],
		turnPrefixMessages: [],
		isSplitTurn: false,
		previousSummary: normalizePreviousSummary(preparation.previousSummary),
	};
}

/**
 * Old sessions may hold a raw ScaleDown envelope as the previous summary.
 * Opportunistically unwrap it; leave ordinary summaries untouched.
 */
function normalizePreviousSummary(previous: string | undefined): string | undefined {
	if (!previous || !previous.trimStart().startsWith("{")) return previous;
	const unwrapped = unwrapScaleDownSummary(previous);
	return unwrapped.ok ? unwrapped.summary : previous;
}

function plainTextSummary(raw: string): UnwrapResult {
	const summary = raw.trim();
	if (summary.length === 0) {
		return { ok: false, reason: "ScaleDown returned an empty summary" };
	}
	return { ok: true, summary, truncated: false };
}

/**
 * ScaleDown's direct API rejects `stream: true`, but qi's `compact()` always
 * requests a stream (completeSimple streams internally). This is a permanent
 * incompatibility, not a transient failure: callers should advise the OpenRouter
 * route and abstain.
 */
export function isScaleDownStreamingRejection(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /streaming is not supported/i.test(message);
}

export type UnwrapResult =
	| { ok: true; summary: string; truncated: boolean; notice?: string }
	| { ok: false; reason: string };

/**
 * Find the end (exclusive) of the leading JSON object, respecting strings and
 * escapes. Returns -1 when the text does not start with a complete object.
 */
function findJsonObjectEnd(text: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
	}
	return -1;
}

/**
 * Fail closed for the direct API: anything that is not a JSON object with a
 * non-empty string `summary` is rejected (R-SUMMODEL-027). The host appends its
 * `<read-files>`/`<modified-files>` block after the model text, so the trailing
 * suffix is preserved and re-appended after unwrapping (ADR-0009 G3).
 *
 * The OpenRouter/Kilo route normalises the envelope away and returns the summary
 * as plain markdown, so `allowPlainText` accepts that form (observed live: the
 * gateway strips ScaleDown's `{summary, finish_reason}` wrapper). Truncation is
 * then decided by the host from the outer finish reason, which it already
 * rejects before returning a result.
 */
export function unwrapScaleDownSummary(raw: string, options: { allowPlainText?: boolean } = {}): UnwrapResult {
	const text = raw.trimStart();
	if (!text.startsWith("{")) {
		if (options.allowPlainText) return plainTextSummary(raw);
		return { ok: false, reason: "ScaleDown returned non-JSON content; expected the documented summary envelope" };
	}
	const end = findJsonObjectEnd(text);
	if (end < 0) {
		return { ok: false, reason: "ScaleDown returned an incomplete JSON envelope" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(0, end));
	} catch {
		if (options.allowPlainText) return plainTextSummary(raw);
		return { ok: false, reason: "ScaleDown returned non-JSON content; expected the documented summary envelope" };
	}
	if (!isRecord(parsed)) {
		if (options.allowPlainText) return plainTextSummary(raw);
		return { ok: false, reason: "ScaleDown envelope was not a JSON object" };
	}
	const summary = parsed.summary;
	if (typeof summary !== "string" || summary.trim().length === 0) {
		if (options.allowPlainText) return plainTextSummary(raw);
		return { ok: false, reason: "ScaleDown envelope missing a non-empty `summary` string" };
	}
	const suffix = text.slice(end).trimEnd();
	return {
		ok: true,
		summary: suffix.length > 0 ? `${summary}${suffix}` : summary,
		truncated: parsed.finish_reason === "length",
		notice: typeof parsed.notice === "string" ? parsed.notice : undefined,
	};
}
