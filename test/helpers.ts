import type { Api, Model } from "@bramburn/qi-ai";
import type {
	CompactionResult,
	ExtensionContext,
	ModelRegistry,
	SessionBeforeCompactEvent,
} from "@bramburn/qi-coding-agent";
import type { Candidate } from "../src/candidates.ts";
import { getModelSelectorSearchText } from "../src/search.ts";

export interface FakeModel extends Model<Api> {
	provider: string;
	id: string;
}

export function fakeModel(provider: string, id: string, overrides: Partial<Model<Api>> = {}): FakeModel {
	return {
		id,
		name: `${provider} ${id}`,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		...overrides,
	};
}

export interface FakeRegistryOptions {
	models: Model<Api>[];
	unauthenticated?: string[];
}

export interface FakeRegistry {
	registry: ModelRegistry;
	getAll(): Model<Api>[];
	find(provider: string, modelId: string): Model<Api> | undefined;
	hasConfiguredAuth(model: Model<Api>): boolean;
	getApiKeyAndHeaders(
		model: Model<Api>,
	): Promise<
		| { ok: true; apiKey?: string; headers?: Record<string, string | null>; env?: Record<string, string> }
		| { ok: false; error: string }
	>;
}

export function fakeRegistry(options: FakeRegistryOptions): FakeRegistry {
	const unauthenticated = new Set(options.unauthenticated ?? []);
	const registry = {
		getAll: () => [...options.models],
		find: (provider: string, modelId: string) =>
			options.models.find((model) => model.provider === provider && model.id === modelId),
		hasConfiguredAuth: (model: Model<Api>) => !unauthenticated.has(model.provider),
		getApiKeyAndHeaders: async (model: Model<Api>) => {
			if (unauthenticated.has(model.provider)) {
				return { ok: false as const, error: `No API key found for "${model.provider}"` };
			}
			return {
				ok: true as const,
				apiKey: `${model.provider}-key`,
				headers: { "x-provider": model.provider, "x-deleted": null },
				env: { PROVIDER: model.provider },
			};
		},
	};
	return { ...registry, registry: registry as unknown as ModelRegistry };
}

export interface FakeContextOptions {
	modelRegistry: ModelRegistry;
	model?: Model<Api>;
	cwd?: string;
	hasUI?: boolean;
	mode?: "tui" | "rpc" | "json" | "print";
}

export interface FakeContext {
	ctx: ExtensionContext;
	notifications: { message: string; type?: "info" | "warning" | "error" }[];
	selections: string[][];
	select: (values: string[]) => void;
}

export function fakeContext(options: FakeContextOptions): FakeContext {
	const notifications: FakeContext["notifications"] = [];
	const selections: string[][] = [];
	const queue: string[] = [];

	const ctx = {
		ui: {
			notify: (message: string, type?: "info" | "warning" | "error") => {
				notifications.push({ message, type });
			},
			select: async (title: string, values: string[]) => {
				selections.push(values);
				void title;
				return queue.shift();
			},
			setStatus: () => {},
		},
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		cwd: options.cwd ?? process.cwd(),
		modelRegistry: options.modelRegistry,
		model: options.model,
		sessionManager: {},
		scopedModels: [],
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getSystemPrompt: () => "",
		isDeepseekHarnessEnabled: () => false,
	} as unknown as ExtensionContext;

	return {
		ctx,
		notifications,
		selections,
		select: (values) => queue.push(...values),
	};
}

export function fakeCompactEvent(overrides: Partial<SessionBeforeCompactEvent> = {}): SessionBeforeCompactEvent {
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "entry-2",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 100_000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
		},
		branchEntries: [],
		reason: "manual",
		willRetry: false,
		signal: new AbortController().signal,
		...overrides,
	} as SessionBeforeCompactEvent;
}

export function fakeCompactionResult(summary = "summary"): CompactionResult {
	return { summary, firstKeptEntryId: "entry-2", tokensBefore: 100_000 };
}

export function candidateOf(model: Model<Api>): Candidate {
	return {
		provider: model.provider,
		modelId: model.id,
		name: model.name,
		api: model.api,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		reasoning: model.reasoning,
		searchText: getModelSelectorSearchText({ id: model.id, provider: model.provider, name: model.name }),
		detail: `ctx ${model.contextWindow}, out ${model.maxTokens}`,
		ref: `${model.provider}/${model.id}`,
	};
}
