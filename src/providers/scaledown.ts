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
 * Response: `choices[0].message.content` is a JSON string; the usable summary
 * is its parsed `summary` field. The inner `finish_reason: "length"` is the
 * authoritative truncation signal on EVERY route, even when the outer
 * chat-completion finish reason is "stop".
 *
 * This module is formatting and validation only: no chunking, no retry, no
 * direct provider call (R-SUMMODEL-006, as amended by ADR-0009).
 */

import type { SessionBeforeCompactEvent } from "@bramburn/qi-coding-agent";

/** Direct-route hard cap. Larger `max_tokens` values are capped server-side. */
export const SCALEDOWN_DIRECT_MAX_OUTPUT_TOKENS = 1000;

/** Fallback when the registry does not advertise an output budget. */
const DEFAULT_OUTPUT_TOKENS = 1000;

export type ScaleDownRoute = "direct" | "gateway";

export interface ScaleDownModelLike {
	id: string;
	provider?: string;
	baseUrl?: string;
	maxTokens?: number;
	samplingParams?: unknown;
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

/**
 * Shape the host preparation into one plain-text user message. Preserves
 * `firstKeptEntryId`, `tokensBefore`, `fileOps`, and `settings` because the host
 * uses them for the result and the appended file-operation block (ADR-0009 G1).
 *
 * Deliberately one message: `generateSummaryWithUsage()` does not chunk a
 * single message, so exactly one ScaleDown envelope is produced and its inner
 * truncation can be validated for the whole summary.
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
