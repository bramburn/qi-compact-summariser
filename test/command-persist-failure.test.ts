import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@bramburn/qi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-persist-failure-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

vi.mock("../src/storage.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/storage.ts")>();
	return {
		...actual,
		writeTextAtomic: async () => {
			throw new Error("disk is read-only");
		},
	};
});

const { getArgumentCompletions, handleCompactModelCommand } = await import("../src/command.ts");
const { fakeContext, fakeModel, fakeRegistry } = await import("./helpers.ts");
const { createSummariserSession } = await import("../src/session.ts");

const cheap = fakeModel("cheap-provider", "big-output", { maxTokens: 64_000 });
const sessionModel = fakeModel("session-provider", "session-model", { maxTokens: 8_192 });

function setup() {
	const fake = fakeRegistry({ models: [sessionModel, cheap] });
	return fakeContext({ modelRegistry: fake.registry, model: sessionModel, cwd: agentDir });
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("write-through failure", () => {
	it("keeps the in-memory selection and warns exactly once per session", async () => {
		const ctx = setup();
		const session = createSummariserSession();

		await handleCompactModelCommand("cheap-provider/big-output", ctx.ctx as ExtensionCommandContext, session);
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });

		await handleCompactModelCommand("cheap-provider/big-output", ctx.ctx as ExtensionCommandContext, session);

		const warnings = ctx.notifications.filter((n) => n.type === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.message).toContain("Could not write qi settings");
		expect(warnings[0]?.message).toContain("this session only");
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("still completes selection and argument completions after a failed save", async () => {
		const ctx = setup();
		const session = createSummariserSession();

		await handleCompactModelCommand("cheap-provider/big-output", ctx.ctx as ExtensionCommandContext, session);

		expect(getArgumentCompletions("cheap", session)?.length).toBeGreaterThan(0);
		expect(ctx.notifications.some((n) => n.type === "warning")).toBe(true);
	});
});
