/**
 * Non-streaming transport for the ScaleDown DIRECT route (ADR-0013).
 *
 * qi always consumes an `AssistantMessageEventStream`, but ScaleDown's direct
 * API rejects streaming requests (W-40). This transport performs ONE
 * non-streaming fetch and replays the answer as synthetic stream events.
 *
 * It is transport only: no chunking, retries, budget logic, or summarisation
 * (R-SUMMODEL-006 as amended by ADR-0013). Each response envelope is unwrapped
 * via `unwrapScaleDownSummary` (fail-closed) and any inner
 * `finish_reason: "length"` is surfaced as `stopReason: "length"`. That lets
 * qi's sequential chunk folding pass clean plain-text `<previous-summary>`
 * between chunks and lets qi's own split-and-retry recover from per-chunk
 * truncation while preserving R-SUMMODEL-007/027/028.
 *
 * Host wiring verified against qi 0.85.2:
 * - `compact()` calls `completeSummarization()`, which uses the caller-supplied
 *   `streamFn` when present and otherwise falls back to the global
 *   `completeSimple()` (which never sees extension-registered providers).
 *   The extension therefore passes this function as `compact()`'s `streamFn`.
 * - `qi.registerProvider()` also installs the same handler for registry paths
 *   (`ctx.modelRegistry.complete`, session model calls), but requires an `api`
 *   to dispatch (`provider-composer.js`: "api" is required with streamSimple).
 *   Registering `{ api, streamSimple }` without `models` preserves the existing
 *   catalog/models.json models for that provider.
 */

import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
} from "@bramburn/qi-ai";
import { calculateCost, createAssistantMessageEventStream } from "@bramburn/qi-ai";
import type { ExtensionAPI, ModelRegistry } from "@bramburn/qi-coding-agent";
import { debugLog } from "./debug.ts";
import {
	isScaleDownSummariser,
	type ScaleDownModelLike,
	scaleDownRoute,
	unwrapScaleDownSummary,
} from "./providers/scaledown.ts";

/** Direct API output cap for `max_tokens` (probed 2026-12-22, ADR-0009 addendum 3). */
export const SCALEDOWN_DIRECT_MAX_TOKENS = 4000;
export const REQUEST_TIMEOUT_MS = 120_000;

type DirectMessage = { role: "system" | "user" | "assistant"; content: string };

/** Route detection: direct ScaleDown models only (never gateways). */
export function isScaleDownDirectModel(model: ScaleDownModelLike): boolean {
	if (!isScaleDownSummariser(model) || scaleDownRoute(model) !== "direct") return false;
	try {
		return new URL(model.baseUrl ?? "").hostname === "api.scaledown.ai";
	} catch {
		return false;
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block !== "object" || block === null) return "";
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string") return b.text;
			if (b.type === "toolCall") return `[tool call ${String(b.name)}] ${JSON.stringify(b.arguments ?? {})}`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Defensive rendering: the direct-route adapter already flattens to one user
 * message, but a caller may hand us several. ScaleDown summarises only the last
 * user message, so everything is joined into exactly one user message (the
 * system prompt stays separate, as the documented API allows).
 */
function toDirectMessages(context: Context): DirectMessage[] {
	const out: DirectMessage[] = [];
	const system = context.systemPrompt?.trim();
	if (system) out.push({ role: "system", content: system });
	const parts: string[] = [];
	for (const message of context.messages) {
		const text = textOf((message as { content?: unknown }).content).trim();
		if (!text) continue;
		parts.push(message.role === "assistant" ? `[assistant]\n${text}` : text);
	}
	const joined = parts.join("\n\n").trim();
	if (joined) out.push({ role: "user", content: joined });
	return out;
}

function endpointFor(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return /\/v1$/.test(trimmed) ? `${trimmed}/chat/completions` : `${trimmed}/v1/chat/completions`;
}

function requestHeaders(options: SimpleStreamOptions | undefined): Record<string, string> {
	const headers: Record<string, string> = { "content-type": "application/json" };
	for (const [key, value] of Object.entries(options?.headers ?? {})) {
		if (value !== null) headers[key] = value;
	}
	if (options?.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
	return headers;
}

function maxTokensFor(model: Model<Api>, options: SimpleStreamOptions | undefined): number {
	const requested = options?.maxTokens ?? (model.maxTokens > 0 ? model.maxTokens : SCALEDOWN_DIRECT_MAX_TOKENS);
	return Math.max(1, Math.min(SCALEDOWN_DIRECT_MAX_TOKENS, requested));
}

interface DirectPayload {
	model: string;
	messages: DirectMessage[];
	max_tokens: number;
}

interface DirectResponse {
	choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
	usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * Perform one non-streaming direct request and replay it as stream events.
 * Never throws: failures terminate the stream with an `error` event.
 */
export function streamScaleDownDirect(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	void (async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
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
			stopReason: "pending",
			timestamp: Date.now(),
		};
		const controller = new AbortController();
		const onUserAbort = () => controller.abort();
		options?.signal?.addEventListener("abort", onUserAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? REQUEST_TIMEOUT_MS);
		try {
			stream.push({ type: "start", partial: output });
			const messages = toDirectMessages(context);
			if (messages.length === 0) throw new Error("400: no input text");
			if (options?.signal?.aborted) throw new Error("The operation was aborted.");
			const payload: DirectPayload = {
				model: model.id,
				messages,
				max_tokens: maxTokensFor(model, options),
			};
			// `stream` is deliberately OMITTED: the direct API rejects streaming (W-40).
			// No tools, no sampling params: the direct route accepts only
			// model/messages/max_tokens.
			let requestBody: unknown = payload;
			if (options?.onPayload) {
				const replaced = await options.onPayload(payload, model);
				if (replaced !== undefined) requestBody = replaced;
			}
			debugLog(
				`scaledown-direct: non-streaming call ${model.provider}/${model.id}, max_tokens=${payload.max_tokens}`,
			);
			const doFetch = options?.fetch ?? globalThis.fetch;
			const response = await doFetch(endpointFor(model.baseUrl), {
				method: "POST",
				headers: requestHeaders(options),
				body: JSON.stringify(requestBody),
				signal: controller.signal,
			});
			if (options?.onResponse) {
				await options.onResponse(
					{ status: response.status, headers: Object.fromEntries(response.headers.entries()) },
					model,
				);
			}
			if (!response.ok) {
				const body = await response.text().catch(() => "");
				// Status-prefixed message keeps classifyCompactionError's taxonomy working
				// (402 billing, 422 request, 500/504 transient - R-SUMMODEL-029).
				throw new Error(`${response.status}: ${body || response.statusText}`);
			}
			const parsed = (await response.json()) as DirectResponse;
			const content = parsed.choices?.[0]?.message?.content;
			if (typeof content !== "string" || content.length === 0) {
				throw new Error("422: malformed response body (missing choices[0].message.content)");
			}
			// Unwrap the direct JSON envelope per call so qi's sequential folding
			// receives plain-text summaries for `<previous-summary>`, and surface
			// inner `finish_reason: "length"` as `stopReason: "length"` so qi's
			// truncation guard and split-and-retry engage on every chunk
			// (R-SUMMODEL-007/027/028, ADR-0013 addendum).
			const unwrapped = unwrapScaleDownSummary(content);
			if (!unwrapped.ok) {
				throw new Error(`422: ${unwrapped.reason}`);
			}
			output.content.push({ type: "text", text: unwrapped.summary });
			output.stopReason = parsed.choices?.[0]?.finish_reason === "length" || unwrapped.truncated ? "length" : "stop";
			output.usage.input = parsed.usage?.prompt_tokens ?? 0;
			output.usage.output = parsed.usage?.completion_tokens ?? 0;
			output.usage.totalTokens = output.usage.input + output.usage.output;
			calculateCost(model, output.usage);
			stream.push({ type: "text_start", contentIndex: 0, partial: output });
			stream.push({ type: "text_delta", contentIndex: 0, delta: unwrapped.summary, partial: output });
			stream.push({ type: "text_end", contentIndex: 0, content: unwrapped.summary, partial: output });
			stream.push({ type: "done", reason: output.stopReason === "length" ? "length" : "stop", message: output });
			stream.end();
		} catch (error) {
			if (options?.signal?.aborted) {
				output.stopReason = "aborted";
				output.errorMessage = "The operation was aborted.";
			} else {
				output.stopReason = "error";
				output.errorMessage = controller.signal.aborted
					? "request timed out"
					: error instanceof Error
						? error.message
						: String(error);
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onUserAbort);
		}
	})();
	return stream;
}

/**
 * Register the non-streaming transport for every direct-route ScaleDown
 * provider present in the registry. Idempotent; never throws (R-SUMMODEL-013).
 * Returns the set of provider ids successfully adapted, so callers can keep
 * the selection guard for providers where registration failed.
 */
export function registerScaleDownDirectTransport(
	qi: Pick<ExtensionAPI, "registerProvider">,
	registry: ModelRegistry,
): Set<string> {
	const adapted = new Set<string>();
	try {
		for (const model of registry.getAll()) {
			const provider = model.provider;
			if (adapted.has(provider) || !isScaleDownDirectModel(model)) continue;
			try {
				// qi 0.85.2 requires `api` when `streamSimple` is present; omitting
				// `models` preserves the catalog/models.json models for the provider.
				qi.registerProvider(provider, { api: model.api, streamSimple: streamScaleDownDirect });
				adapted.add(provider);
				debugLog(`scaledown-direct: transport registered for provider ${provider}`);
			} catch (error) {
				debugLog(`scaledown-direct: transport registration failed for ${provider}: ${String(error)}`);
			}
		}
	} catch (error) {
		debugLog(`scaledown-direct: transport enumeration failed: ${String(error)}`);
	}
	return adapted;
}
