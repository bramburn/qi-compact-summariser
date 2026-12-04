import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stubbed replay of the real cascade (ADR-0008):
 *   504 -> abort -> ScaleDown 400 -> later `/compact` must issue a fresh host
 *   call, and the capability-blocked ref must abstain from then on.
 */

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-replay-"));
const cwd = mkdtempSync(join(tmpdir(), "qi-compact-summariser-replay-cwd-"));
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

import { fakeCompactEvent, fakeCompactionResult, fakeContext, fakeModel, fakeRegistry } from "./helpers.ts";

const compactMock = vi.mocked(compact);
const sessionModel = fakeModel("session-provider", "session-model");
const summariserModel = fakeModel("scale-down", "summariser", { maxTokens: 64_000 });
const capableModel = fakeModel("capable-provider", "tool-capable", { maxTokens: 64_000 });

const SCALEDOWN_400 =
	'400: {"message":"Tool calls and tool messages are not supported","code":400, "metadata":{"provider_name":"ScaleDown"}}';

beforeEach(async () => {
	compactMock.mockReset();
	testFallback = undefined;
	hostCompactionModel = undefined;
	await clearSelection();
	delete process.env.QI_COMPACT_MODEL;
});

describe("incident cascade replay", () => {
	it("recovers from 504, abort, and a capability 400 in order", async () => {
		await saveSelection(summariserModel.provider, summariserModel.id);
		const fake = fakeRegistry({ models: [sessionModel, summariserModel, capableModel] });
		const { ctx, notifications } = fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd });
		const session = createSummariserSession();

		// 1. Gateway timeout: one transient warning, ref stays usable.
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: error code: 504"));
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), ctx, session)).toBeUndefined();
		expect(session.capabilityBlockedRefs.size).toBe(0);
		expect(notifications.filter((n) => n.type === "warning")).toHaveLength(1);
		expect(notifications.at(-1)?.message).toContain("504");
		expect(session.flight).toBeUndefined();

		// 2. Superseded compaction: cancels the host run silently, no warning,
		// flight cleared. `{ cancel: true }` maps to "Compaction cancelled" in the
		// host, so qi does not summarise again with a dead signal (ADR-0012).
		const before = notifications.length;
		compactMock.mockRejectedValueOnce(new Error("Summarization failed: The operation was aborted."));
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), ctx, session)).toEqual({ cancel: true });
		expect(notifications).toHaveLength(before);
		expect(session.flight).toBeUndefined();

		// 3. Tool-incompatible summariser: one actionable warning, ref blocked.
		compactMock.mockRejectedValueOnce(new Error(SCALEDOWN_400));
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), ctx, session)).toBeUndefined();
		expect(session.capabilityBlockedRefs.has("scale-down/summariser")).toBe(true);
		expect(notifications.at(-1)?.message).toContain("rejected tool messages");

		// 4. The next `/compact` abstains: no host call, no new notification.
		const callsBefore = compactMock.mock.calls.length;
		const countBefore = notifications.length;
		expect(await handleSessionBeforeCompact(fakeCompactEvent(), ctx, session)).toBeUndefined();
		expect(compactMock.mock.calls.length).toBe(callsBefore);
		expect(notifications).toHaveLength(countBefore);

		// 5. After the user re-selects a capable model, compaction calls the host again.
		session.selection = { provider: capableModel.provider, modelId: capableModel.id };
		session.capabilityBlockedRefs.clear();
		compactMock.mockResolvedValueOnce(fakeCompactionResult("recovered"));
		const recovered = await handleSessionBeforeCompact(fakeCompactEvent(), ctx, session);
		expect(recovered?.compaction?.summary).toBe("recovered");
	});
});
