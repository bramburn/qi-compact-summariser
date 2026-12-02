import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-hydrate-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { clearSelection, getStatePath, saveSelection } = await import("../src/config.ts");
const { createSummariserSession, hydrateSessionState } = await import("../src/session.ts");
const { fakeContext, fakeModel, fakeRegistry } = await import("./helpers.ts");

function context() {
	const fake = fakeRegistry({ models: [fakeModel("cheap-provider", "big-output")] });
	return fakeContext({ modelRegistry: fake.registry });
}

beforeEach(async () => {
	await clearSelection();
});

describe("session_start hydration", () => {
	it("restores a persisted selection into the session cache", async () => {
		await saveSelection("cheap-provider", "big-output");
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(ctx.notifications).toEqual([]);
	});

	it("leaves the session empty when nothing is persisted", async () => {
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toBeUndefined();
		expect(ctx.notifications).toEqual([]);
	});

	it("migrates a v1 file once and notifies once", async () => {
		writeFileSync(
			getStatePath(),
			JSON.stringify({ version: 1, provider: "cheap-provider", modelId: "big-output", selectedAt: null }),
			"utf8",
		);
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);
		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		const infos = ctx.notifications.filter((n) => n.type === "info");
		expect(infos).toHaveLength(1);
		expect(infos[0]?.message).toContain("version 2");
	});

	it("reports a corrupt state file once across restarts of the handler", async () => {
		writeFileSync(getStatePath(), "{not json", "utf8");
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);
		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toBeUndefined();
		expect(ctx.notifications).toHaveLength(1);
		expect(ctx.notifications[0]?.message).toContain("Could not parse");
	});
});
