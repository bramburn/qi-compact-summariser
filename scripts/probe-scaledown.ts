/**
 * Read-only ScaleDown probes (ADR-0013, WP-1/WP-2).
 *
 * Never prints the API key or any request header value. Every call is bounded
 * by a 60s AbortSignal timeout and never sends sampling parameters, `document`,
 * or `document_mime_type`.
 *
 * Usage:
 *   bun scripts/probe-scaledown.ts [--target models|summarize|gateway-parity]
 *
 * `models` is free and only validates credentials. `summarize` and
 * `gateway-parity` spend credits.
 */

const BASE_URL = "https://api.scaledown.ai";
const TIMEOUT_MS = 60_000;

export {};

type Target = "models" | "summarize" | "gateway-parity";

function resolveKey(): { key: string; source: string } | undefined {
	const direct = process.env.SCALEDOWN_API_KEY?.trim();
	if (direct) return { key: direct, source: "SCALEDOWN_API_KEY" };
	const prefixed = process.env.QI_SCALEDOWN_API_KEY?.trim();
	if (prefixed) return { key: prefixed, source: "QI_SCALEDOWN_API_KEY" };
	return undefined;
}

function targetFromArgs(argv: string[]): Target {
	const index = argv.indexOf("--target");
	const value = index >= 0 ? argv[index + 1] : undefined;
	if (value === "summarize" || value === "gateway-parity") return value;
	return "models";
}

async function post(key: string, body: unknown): Promise<Response> {
	return fetch(`${BASE_URL}/v1/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-api-key": key },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
}

interface Envelope {
	summary?: unknown;
	input_chars?: unknown;
	output_chars?: unknown;
	latency_ms?: unknown;
	input_tokens?: unknown;
	finish_reason?: unknown;
	notice?: unknown;
	ocr_text?: unknown;
}

function parseEnvelope(raw: unknown): Envelope | undefined {
	if (typeof raw !== "string") return undefined;
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null ? (parsed as Envelope) : undefined;
	} catch {
		return undefined;
	}
}

function firstChars(value: unknown, n: number): string {
	return typeof value === "string" ? value.slice(0, n) : String(value);
}

async function runModels(key: string): Promise<void> {
	const response = await fetch(`${BASE_URL}/v1/models`, {
		headers: { "x-api-key": key },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	console.log(`HTTP ${response.status}`);
	console.log(`content-type: ${response.headers.get("content-type") ?? "(none)"}`);
	const text = await response.text();
	let ids: string[] = [];
	try {
		const parsed = JSON.parse(text) as { data?: Array<{ id?: string }>; models?: unknown[] };
		ids = (parsed.data ?? []).map((entry) => entry.id ?? "").filter(Boolean);
	} catch {
		console.log(`body (first 200): ${text.slice(0, 200)}`);
		return;
	}
	console.log(`models: ${JSON.stringify(ids)}`);
	console.log(`has summarize: ${ids.includes("summarize")}`);
	console.log(`has summarize-1: ${ids.includes("summarize-1")}`);
}

const STRUCTURED_INSTRUCTIONS =
	"Use this EXACT format: ## Goal, then ## Progress with bullet points. Preserve exact file paths. Keep each section concise.";

const CONTEXT =
	"The user asked to fix a failing test in src/a.ts. The assistant read src/a.ts and found an off-by-one error in the loop bound. The assistant edited the file and reran the test.";

async function runSummarize(key: string): Promise<void> {
	const started = Date.now();
	const response = await post(key, {
		model: "summarize-1",
		messages: [
			{ role: "system", content: STRUCTURED_INSTRUCTIONS },
			{ role: "user", content: CONTEXT },
		],
		max_tokens: 32,
	});
	const elapsed = Date.now() - started;
	console.log(`HTTP ${response.status}`);
	console.log(`content-type: ${response.headers.get("content-type") ?? "(none)"}`);
	const text = await response.text();
	if (response.status !== 200) {
		console.log(`body (first 400): ${text.slice(0, 400)}`);
		return;
	}
	let completion: {
		usage?: { prompt_tokens?: number; completion_tokens?: number };
		choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
	};
	try {
		completion = JSON.parse(text);
	} catch {
		console.log(`body is not JSON (first 400): ${text.slice(0, 400)}`);
		return;
	}
	const choice = completion.choices?.[0];
	const envelope = parseEnvelope(choice?.message?.content);
	console.log(`outer finish_reason: ${choice?.finish_reason ?? "(none)"}`);
	console.log(`usage.prompt_tokens: ${completion.usage?.prompt_tokens ?? "(none)"}`);
	console.log(`usage.completion_tokens: ${completion.usage?.completion_tokens ?? "(none)"}`);
	console.log(`envelope parsed: ${envelope !== undefined}`);
	if (!envelope) {
		console.log(`raw content (first 400): ${firstChars(choice?.message?.content, 400)}`);
		return;
	}
	console.log(`envelope.finish_reason: ${String(envelope.finish_reason)}`);
	console.log(`envelope.input_tokens: ${String(envelope.input_tokens)}`);
	console.log(`envelope.latency_ms: ${String(envelope.latency_ms)}`);
	console.log(`envelope.output_chars: ${String(envelope.output_chars)}`);
	console.log(`envelope.notice: ${String(envelope.notice)}`);
	console.log(`summary (first 200): ${firstChars(envelope.summary, 200)}`);
	console.log(`total elapsed: ${elapsed}ms`);
}

async function oneUser(key: string, text: string): Promise<Envelope | undefined> {
	const response = await post(key, {
		model: "summarize-1",
		messages: [{ role: "user", content: text }],
		max_tokens: 64,
	});
	const textBody = await response.text();
	if (response.status !== 200) {
		console.log(`HTTP ${response.status} body (first 400): ${textBody.slice(0, 400)}`);
		return undefined;
	}
	try {
		const completion = JSON.parse(textBody) as { choices?: Array<{ message?: { content?: unknown } }> };
		return parseEnvelope(completion.choices?.[0]?.message?.content);
	} catch {
		console.log(`body is not JSON (first 400): ${textBody.slice(0, 400)}`);
		return undefined;
	}
}

async function runGatewayParity(key: string): Promise<void> {
	console.log("A: one user message containing the full text");
	const single = await oneUser(key, "ALPHA bravo charlie");
	console.log(`A summary: ${firstChars(single?.summary, 400)}`);

	console.log("B: three user messages, one token each");
	const response = await post(key, {
		model: "summarize-1",
		messages: [
			{ role: "user", content: "ALPHA" },
			{ role: "user", content: "bravo" },
			{ role: "user", content: "charlie" },
		],
		max_tokens: 64,
	});
	const textBody = await response.text();
	if (response.status !== 200) {
		console.log(`HTTP ${response.status} body (first 400): ${textBody.slice(0, 400)}`);
		return;
	}
	let multi: Envelope | undefined;
	try {
		const completion = JSON.parse(textBody) as { choices?: Array<{ message?: { content?: unknown } }> };
		multi = parseEnvelope(completion.choices?.[0]?.message?.content);
	} catch {
		console.log(`body is not JSON: ${textBody.slice(0, 200)}`);
	}
	const summary = firstChars(multi?.summary, 400);
	console.log(`B summary: ${summary}`);
	const lower = summary.toLowerCase();
	console.log(`B mentions ALPHA: ${lower.includes("alpha")}`);
	console.log(`B mentions bravo: ${lower.includes("bravo")}`);
	console.log(`B mentions charlie: ${lower.includes("charlie")}`);
	console.log(
		`X2 verdict: ${!lower.includes("alpha") || !lower.includes("bravo") ? "CONFIRMED data loss on multi-user-message input" : "NOT confirmed (all tokens present)"}`,
	);
}

async function main(): Promise<void> {
	const target = targetFromArgs(process.argv.slice(2));
	const credential = resolveKey();
	if (!credential) {
		console.log("No ScaleDown credential found (SCALEDOWN_API_KEY / QI_SCALEDOWN_API_KEY).");
		process.exit(1);
	}
	console.log(`target: ${target}`);
	console.log(`auth source: ${credential.source}`);
	try {
		if (target === "models") await runModels(credential.key);
		else if (target === "summarize") await runSummarize(credential.key);
		else await runGatewayParity(credential.key);
	} catch (error) {
		console.log(`probe failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
		process.exit(1);
	}
}

await main();
