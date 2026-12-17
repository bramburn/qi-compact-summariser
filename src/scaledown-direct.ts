/**
 * Direct ScaleDown `summarize` transport (ADR-0013, WP-1/WP-2).
 *
 * ScaleDown's direct API is OpenAI-shaped but deliberately non-streaming: the
 * full result is returned in one response and `stream: true` is rejected with
 * `400 Streaming is not supported for this model`
 * (https://docs.scaledown.ai/api-reference/summarize.md, Notes). qi's
 * `compact()` always streams, so the only way to use the direct route is to
 * inject a `streamFn` that performs the non-streaming request and synthesizes
 * the assistant message the host expects.
 *
 * This module owns wire behaviour only. The host still owns chunking,
 * split-and-retry, the truncation guard, and persistence. `streamFn` is called
 * once per host chunk; every message in that chunk is joined into exactly one
 * user message (WP-2), because ScaleDown summarises only the LAST user message.
 *
 * No value import from `@bramburn/qi-ai` is used: the event stream is built
 * structurally from type-only imports, keeping ADR-0002's zero runtime
 * dependencies intact.
 */

import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@bramburn/qi-ai";
import type { ModelRegistry } from "@bramburn/qi-coding-agent";
import { classifyCompactionError } from "./errors.ts";
import type { ScaleDownModelLike } from "./providers/scaledown.ts";
import {
	hostChunkBudget,
	isScaleDownSummariser,
	resolveScaleDownGatewayChunkTokens,
	SCALEDOWN_CHUNK_ENV,
	scaleDownRoute,
} from "./providers/scaledown.ts";

export const SCALEDOWN_API_BASE = "https://api.scaledown.ai";
export const SCALEDOWN_CHAT_PATH = "/v1/chat/completions";
export const SCALEDOWN_MODELS_PATH = "/v1/models";

/** Documented hard maximum: larger `max_tokens` values are capped at 4000. */
export const SCALEDOWN_MAX_OUTPUT_TOKENS = 4000;

export const SCALEDOWN_DIRECT_ENV = "QI_SCALEDOWN_DIRECT";
export const SCALEDOWN_MODEL_ENV = "QI_SCALEDOWN_MODEL_ID";
export const SCALEDOWN_TIMEOUT_ENV = "QI_SCALEDOWN_TIMEOUT_MS";
export const SCALEDOWN_API_KEY_ENV = "SCALEDOWN_API_KEY";
export const SCALEDOWN_API_KEY_ENV_ALT = "QI_SCALEDOWN_API_KEY";

export const SCALEDOWN_DIRECT_DEFAULT_TIMEOUT_MS = 300_000;
export const SCALEDOWN_MIN_TIMEOUT_MS = 30_000;
export const SCALEDOWN_MAX_TIMEOUT_MS = 900_000;

export type ScaleDownDirectMode = "off" | "direct";

function isExplicitOff(value: string | undefined): boolean {
	if (typeof value !== "string") return false;
	const normalised = value.trim().toLowerCase();
	return normalised === "0" || normalised === "false" || normalised === "no" || normalised === "off";
}

/**
 * Direct mode is ON when the effective model is ScaleDown and a key resolves,
 * unless `QI_SCALEDOWN_DIRECT` explicitly disables it. This is the "force it"
 * behaviour that actually stops the user's gateway 504; `off` restores the
 * pre-ADR-0013 behaviour byte-for-byte.
 */
export function resolveScaleDownDirectMode(
	model: ScaleDownModelLike | undefined,
	apiKey: string | undefined,
	env: string | undefined = process.env[SCALEDOWN_DIRECT_ENV],
): ScaleDownDirectMode {
	if (!model || !isScaleDownSummariser(model)) return "off";
	if (isExplicitOff(env)) return "off";
	if (!apiKey || apiKey.trim().length === 0) return "off";
	// Explicitly truthy is accepted even without the env default; the key check
	// above still has to pass because a transport without auth cannot work.
	return "direct";
}

export function resolveScaleDownModelId(
	env: string | undefined = process.env[SCALEDOWN_MODEL_ENV],
): "summarize" | "summarize-1" {
	const value = env?.trim().toLowerCase();
	return value === "summarize" ? "summarize" : "summarize-1";
}

/** Chunk target shared with the gateway route (same env var and clamps). */
export function resolveScaleDownChunkTokens(
	model: ScaleDownModelLike,
	env: string | undefined = process.env[SCALEDOWN_CHUNK_ENV],
): number {
	return resolveScaleDownGatewayChunkTokens(model, env);
}

export function resolveScaleDownTimeoutMs(env: string | undefined = process.env[SCALEDOWN_TIMEOUT_ENV]): number {
	const parsed = Number(env);
	const requested =
		typeof env === "string" && env.trim().length > 0 && Number.isFinite(parsed) && parsed > 0
			? Math.floor(parsed)
			: SCALEDOWN_DIRECT_DEFAULT_TIMEOUT_MS;
	return Math.min(Math.max(requested, SCALEDOWN_MIN_TIMEOUT_MS), SCALEDOWN_MAX_TIMEOUT_MS);
}

/**
 * Resolve a direct ScaleDown credential without ever returning it to a
 * user-visible surface (C7). Order: explicit env, then the registry's auth for
 * a direct ScaleDown model.
 */
export async function resolveScaleDownApiKey(
	registry: Pick<ModelRegistry, "getAll" | "getApiKeyAndHeaders">,
	preferredModel?: ScaleDownModelLike,
): Promise<string | undefined> {
	const env = process.env[SCALEDOWN_API_KEY_ENV]?.trim() || process.env[SCALEDOWN_API_KEY_ENV_ALT]?.trim();
	if (env) return env;
	const candidates: ScaleDownModelLike[] = [];
	if (preferredModel && isScaleDownSummariser(preferredModel) && scaleDownRoute(preferredModel) === "direct") {
		candidates.push(preferredModel);
	}
	for (const model of registry.getAll()) {
		if (isScaleDownSummariser(model) && scaleDownRoute(model) === "direct") candidates.push(model);
	}
	for (const model of candidates) {
		try {
			const auth = await registry.getApiKeyAndHeaders(model as Model<Api>);
			if (auth.ok && auth.apiKey) return auth.apiKey;
		} catch {
			// Try the next source; a missing credential is reported as "off".
		}
	}
	return undefined;
}

export interface ScaleDownSummarizeRequest {
	modelId: "summarize" | "summarize-1";
	/** Host system prompt; becomes ScaleDown's summary instructions. */
	instructions: string | undefined;
	/** FULL joined chunk text -> exactly one user message. */
	text: string;
	maxOutputTokens: number;
	signal: AbortSignal;
}

export interface ScaleDownSummarizeResponse {
	status: number;
	/** Raw `choices[0].message.content` (a JSON string carrying the envelope). */
	envelopeText: string;
	outerFinishReason: string | undefined;
	promptTokens: number | undefined;
	completionTokens: number | undefined;
}

export type ScaleDownSummarizeTransport = (request: ScaleDownSummarizeRequest) => Promise<ScaleDownSummarizeResponse>;

export interface ScaleDownTransportDeps {
	apiKey: string;
	timeoutMs?: number;
	baseUrl?: string;
	fetchImpl?: typeof fetch;
}

function clampOutputTokens(value: number): number {
	const requested = Number.isFinite(value) && value > 0 ? Math.floor(value) : SCALEDOWN_MAX_OUTPUT_TOKENS;
	return Math.min(Math.max(requested, 1), SCALEDOWN_MAX_OUTPUT_TOKENS);
}

function retryAfterMs(header: string | null): number {
	const parsed = Number(header);
	if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed * 1000, 30_000);
	return 1_000;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new DOMException("The operation was aborted.", "AbortError"));
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("The operation was aborted.", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function statusError(status: number, body: string): Error {
	const detail = body.trim().slice(0, 300);
	const suffix = detail.length > 0 ? `: ${detail}` : "";
	switch (status) {
		case 400:
			return new Error(`Summarization failed: 400 Bad Request (no input text)${suffix}`);
		case 402:
			return new Error(`Summarization failed: 402 insufficient credits${suffix}`);
		case 422:
			return new Error(`Summarization failed: 422 malformed request body${suffix}`);
		case 429:
			return new Error(`Summarization failed: 429 rate limited${suffix}`);
		case 500:
			return new Error(`Summarization failed: 500 inference service unavailable${suffix}`);
		case 504:
			return new Error(`Summarization failed: 504 Summarization request timed out${suffix}`);
		default:
			return new Error(`Summarization failed: ${status}${suffix}`);
	}
}

interface ChatCompletionBody {
	choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * Wire transport. `stream` is never sent (not even `false`); ScaleDown rejects
 * streaming. `temperature`, `top_p`, `document`, and `document_mime_type` are
 * never sent either.
 */
export function createScaleDownDirectTransport(deps: ScaleDownTransportDeps): ScaleDownSummarizeTransport {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const baseUrl = deps.baseUrl ?? SCALEDOWN_API_BASE;
	const timeoutMs = deps.timeoutMs ?? resolveScaleDownTimeoutMs();
	return async (request) => {
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
		const body = {
			model: request.modelId,
			messages: [
				...(request.instructions ? [{ role: "system" as const, content: request.instructions }] : []),
				{ role: "user" as const, content: request.text },
			],
			max_tokens: clampOutputTokens(request.maxOutputTokens),
		};
		if ("stream" in body) throw new Error("ScaleDown direct transport must never send stream");
		const send = async (): Promise<Response> => {
			try {
				return await fetchImpl(`${baseUrl}${SCALEDOWN_CHAT_PATH}`, {
					method: "POST",
					headers: { "Content-Type": "application/json", "x-api-key": deps.apiKey },
					body: JSON.stringify(body),
					signal,
				});
			} catch (error) {
				if (request.signal.aborted) {
					throw new DOMException("The operation was aborted.", "AbortError");
				}
				// A client timeout is a 504-class failure: never leave it as a bare
				// DOMException that would classify as an abort.
				throw new Error(
					`Summarization failed: 504 Summarization request timed out after ${timeoutMs}ms (${
						error instanceof Error ? error.message : String(error)
					})`,
				);
			}
		};

		let response = await send();
		if (response.status === 429) {
			const wait = retryAfterMs(response.headers.get("retry-after"));
			try {
				await sleep(wait, signal);
			} catch {
				if (request.signal.aborted) {
					throw new DOMException("The operation was aborted.", "AbortError");
				}
				throw new Error("Summarization failed: 429 rate limited");
			}
			response = await send();
		}

		const text = await response.text();
		if (!response.ok) throw statusError(response.status, text);

		let completion: ChatCompletionBody;
		try {
			completion = JSON.parse(text) as ChatCompletionBody;
		} catch {
			throw new Error("Summarization failed: 422 malformed response body (not JSON)");
		}
		const choice = completion.choices?.[0];
		const content = choice?.message?.content;
		const envelopeText = typeof content === "string" ? content : JSON.stringify(content ?? "");
		return {
			status: response.status,
			envelopeText,
			outerFinishReason: choice?.finish_reason,
			promptTokens: completion.usage?.prompt_tokens,
			completionTokens: completion.usage?.completion_tokens,
		};
	};
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

/** Join every message in the host chunk into one text block (WP-2). */
export function joinChunkMessages(context: Context): string {
	return context.messages
		.map((message) => messageText((message as { content?: unknown }).content))
		.filter((text) => text.trim().length > 0)
		.join("\n\n");
}

interface ParsedEnvelope {
	finish_reason?: unknown;
	input_tokens?: unknown;
}

function parseEnvelope(raw: string): ParsedEnvelope | undefined {
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? (parsed as ParsedEnvelope) : undefined;
	} catch {
		return undefined;
	}
}

function mapStopReason(finishReason: unknown): AssistantMessage["stopReason"] {
	return finishReason === "length" ? "length" : "stop";
}

function buildUsage(promptTokens: number | undefined, completionTokens: number | undefined): Usage {
	const input = promptTokens ?? 0;
	const output = completionTokens ?? 0;
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * Synthesize the assistant message the host consumes. The inner envelope's
 * `finish_reason` is authoritative (C5): `length` must surface as
 * `stopReason: "length"` so the host's split-and-retry and the extension's
 * rejection fire unchanged.
 */
export function synthesizeAssistantMessage(model: Model<Api>, response: ScaleDownSummarizeResponse): AssistantMessage {
	const envelope = parseEnvelope(response.envelopeText);
	return {
		role: "assistant",
		content: [{ type: "text", text: response.envelopeText }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: buildUsage(response.promptTokens, response.completionTokens),
		stopReason: mapStopReason(envelope?.finish_reason),
		timestamp: Date.now(),
	};
}

/**
 * Build the single-result event stream structurally. `completeSummarization()`
 * only calls `.result()` (compaction.js:474-475), so this is the minimum the
 * host needs; the async iterator keeps the object a well-formed stream.
 */
export function synthesizeEventStream(message: AssistantMessage): AssistantMessageEventStream {
	const stream = {
		push: () => {},
		end: () => {},
		result: async () => message,
		[Symbol.asyncIterator]: async function* () {
			yield { type: "start", partial: message };
		},
	};
	return stream as unknown as AssistantMessageEventStream;
}

export type ScaleDownStreamFn = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => Promise<AssistantMessageEventStream>;

export interface ScaleDownStreamFnOptions {
	modelId?: "summarize" | "summarize-1";
}

/**
 * Adapt the transport into the `streamFn` argument of the host's `compact()`.
 * `stream: false` semantics come from the transport; the host's chunker,
 * split-and-retry, and truncation guard remain the only implementations.
 */
export function createScaleDownDirectStreamFn(
	transport: ScaleDownSummarizeTransport,
	options: ScaleDownStreamFnOptions = {},
): ScaleDownStreamFn {
	return async (model, context, streamOptions) => {
		const text = joinChunkMessages(context);
		const requested = streamOptions?.maxTokens ?? model.maxTokens ?? SCALEDOWN_MAX_OUTPUT_TOKENS;
		const response = await transport({
			modelId: options.modelId ?? resolveScaleDownModelId(),
			instructions: context.systemPrompt,
			text,
			maxOutputTokens: clampOutputTokens(requested),
			signal: streamOptions?.signal ?? new AbortController().signal,
		});
		return synthesizeEventStream(synthesizeAssistantMessage(model, response));
	};
}

/** Report the route name used in warnings and `/compact-model status`. */
export function describeScaleDownRoute(model: ScaleDownModelLike): string {
	return scaleDownRoute(model) === "direct" ? "direct api.scaledown.ai" : "gateway openrouter";
}

/**
 * Re-exported so callers can classify a transport failure with the same mapper
 * the gateway route uses instead of inventing a second taxonomy.
 */
export function classifyScaleDownError(error: unknown): ReturnType<typeof classifyCompactionError> {
	return classifyCompactionError(error);
}

/** Host chunk budget for a shaped window, exposed for warning arithmetic. */
export function scaleDownHostChunkBudget(contextWindow: number | undefined): number {
	return hostChunkBudget(contextWindow ?? 128_000);
}
