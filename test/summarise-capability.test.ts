import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-capability-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-capability-cwd-"));
let hostCompactionModel: { provider: string; modelId: string } | undefined;

vi.mock("@bramburn/qi-coding-agent", () => ({
	compact: vi.fn(),
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
	SettingsManager: {
		create: () => ({
			getCompactionModel: () => hostCompactionModel,
			setCompactionModel: (model: { provider: string; modelId: string } | undefined) => {
				hostCompactionModel = model;
			},
			flush: async () => {},
			drainErrors: () => [],
		}),
	},
}));

const { compact } = await import("@bramburn/qi-coding-agent");
const { clearSelection } = await import("../src/config.ts");
const { handleSessionBeforeCompact } = await import("../src/summarise.ts");
const { createSummariserSession: createBaseSession } = await import("../src/session.ts");

/**
 * Seed a volatile fallback (ADR-0010): the state a session is in when a qi
 * settings write failed. These suites exercise the interception path, so a
 * non-adapter model must arrive as a fallback rather than as a qi setting
 * (a non-adapter qi setting is deliberately host-owned).
 */
let testFallback: { provider: string; modelId: string } | undefined;
async function saveSelection(provider: string, modelId: string): Promise<void> {
	testFallback = { provider, modelId };
}
function createSummariserSession() {
	const session = createBaseSession();
	if (testFallback) session.selection = { ...testFallback };
	return session;
}
const { handleCompactModelCommand } = await import("../src/command.ts");

import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);

const SCALEDOWN_400 =
	'400: {"message":"Tool calls and tool messages are not supported","code":400, "metadata":{"provider_name":"ScaleDown"}}';

const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });
const summariserModel = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });

function setup() {
	const fake = fakeRegistry({ models: [sessionModel, summariserModel] });
	const context = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
	return { context };
}

beforeEach(async () => {
	compactMock.mockReset();
	testFallback = undefined;
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

describe("capability abstention", () => {
	it("blocks a tool-incompatible summariser after one actionable warning", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error(SCALEDOWN_400));
		const session = createSummariserSession();

		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(result).toBeUndefined();
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(session.capabilityBlockedRefs.has("cheap-provider/big-output")).toBe(true);

		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("rejected tool messages");
		expect(warnings[0]?.message).toContain("ScaleDown");
		expect(warnings[0]?.message).toContain("Falling back to qi's built-in compaction");
		expect(warnings[0]?.message).toContain("/compact-model host");
	});

	it("abstains silently on every later invocation, with no host call", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error(SCALEDOWN_400));
		const session = createSummariserSession();

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		const notificationsAfterFirst = context.notifications.length;

		const second = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);

		expect(second).toBeUndefined();
		expect(compactMock).toHaveBeenCalledTimes(1);
		expect(context.notifications).toHaveLength(notificationsAfterFirst);
	});

	it("does not block transient failures", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: error code: 504"));
		const session = createSummariserSession();

		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		expect(session.capabilityBlockedRefs.size).toBe(0);

		compactMock.mockResolvedValueOnce(fakeCompactionResult("recovered"));
		const next = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		expect(next?.compaction?.summary).toBe("recovered");
		expect(compactMock).toHaveBeenCalledTimes(2);
	});

	it("unblocks a ref when the user re-selects it", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const { context } = setup();
		compactMock.mockRejectedValueOnce(new Error(SCALEDOWN_400));
		const session = createSummariserSession();
		await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		expect(session.capabilityBlockedRefs.has("cheap-provider/big-output")).toBe(true);

		await handleCompactModelCommand("cheap-provider/big-output", context.ctx as never, session);
		expect(session.capabilityBlockedRefs.has("cheap-provider/big-output")).toBe(false);
		// qi now owns a non-adapter setting, so the next compaction is host-owned;
		// the point of this test is that the block was lifted.
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session)).toBeUndefined();
	});

	it("keeps the no-selection path inert", async () => {
		const { context } = setup();
		const session = createSummariserSession();
		const result = await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session);
		expect(result).toBeUndefined();
		expect(compactMock).not.toHaveBeenCalled();
		expect(context.notifications).toEqual([]);
		expect(session.capabilityBlockedRefs.size).toBe(0);
	});
});

describe("host-owned capability advisory (R-SUMMODEL-032 AC4)", () => {
	it("advises once for a capability-blocked qi setting and abstains", async () => {
		hostCompactionModel = { provider: "cheap-provider", modelId: "big-output" };
		const { context } = setup();
		const session = createSummariserSession();
		session.capabilityBlockedRefs.add("cheap-provider/big-output");

		expect(await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session)).toBeUndefined();
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), context.ctx, session)).toBeUndefined();

		expect(compactMock).not.toHaveBeenCalled();
		const warnings = context.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("rejects tool messages");
	});
});
