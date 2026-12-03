import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-hydrate-"));
let hostCompactionModel: { provider: string; modelId: string } | undefined;

vi.mock("@bramburn/qi-coding-agent", () => ({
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

const { clearSelection, getStatePath, STATE_VERSION } = await import("../src/config.ts");
const { createSummariserSession, hydrateSessionState } = await import("../src/session.ts");
const { fakeContext, fakeModel, fakeRegistry } = await import("./helpers.ts");

function context() {
	const fake = fakeRegistry({ models: [fakeModel("cheap-provider", "big-output")] });
	return fakeContext({ modelRegistry: fake.registry });
}

function writeState(value: unknown): void {
	mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
	mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
	writeFileSync(getStatePath(), JSON.stringify(value), "utf8");
}

function readState(): { version: number; selection: unknown } {
	return JSON.parse(readFileSync(getStatePath(), "utf8"));
}

function failingWriter() {
	return {
		getCompactionModel: () => hostCompactionModel,
		setCompactionModel: () => {
			throw new Error("read-only settings");
		},
	};
}

beforeEach(async () => {
	await clearSelection();
	rmSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true, force: true });
	hostCompactionModel = undefined;
});

describe("session_start hydration (v4, ADR-0010)", () => {
	it("starts empty when nothing is persisted", async () => {
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toBeUndefined();
		expect(ctx.notifications).toEqual([]);
	});

	it("imports a v3 selection into qi settings once and writes v4", async () => {
		const v3 = {
			version: 3,
			selection: { provider: "cheap-provider", modelId: "big-output" },
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		writeState(v3);
		const original = readFileSync(getStatePath(), "utf8");
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);

		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(session.selection).toBeUndefined();
		expect(readState()).toMatchObject({ version: STATE_VERSION, selection: null });
		expect(readFileSync(`${getStatePath()}.v3.bak`, "utf8")).toBe(original);
		expect(ctx.notifications.some((n) => n.message.includes("imported into qi's compactionModel"))).toBe(true);
	});

	it("keeps an existing qi setting and discards the v3 selection", async () => {
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		writeState({ version: 3, selection: { provider: "cheap-provider", modelId: "big-output" }, updatedAt: "x" });
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);

		expect(hostCompactionModel).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(session.selection).toBeUndefined();
		expect(readState()).toMatchObject({ version: STATE_VERSION, selection: null });
		expect(ctx.notifications.some((n) => n.message.includes("already exists and wins"))).toBe(true);
	});

	it("keeps the v3 file and the fallback when the settings write fails, then retries", async () => {
		const v3 = { version: 3, selection: { provider: "cheap-provider", modelId: "big-output" }, updatedAt: "x" };
		writeState(v3);
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx, { writer: failingWriter() });

		expect(hostCompactionModel).toBeUndefined();
		expect(session.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(readState()).toMatchObject({
			version: 3,
			selection: { provider: "cheap-provider", modelId: "big-output" },
		});
		expect(ctx.notifications.some((n) => n.type === "warning" && n.message.includes("retried"))).toBe(true);

		// Next load uses a working writer and completes the import.
		const retrySession = createSummariserSession();
		await hydrateSessionState(retrySession, context().ctx);
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(readState()).toMatchObject({ version: STATE_VERSION, selection: null });
	});

	it("chains a v1 file to v4 and imports its selection", async () => {
		writeState({ version: 1, provider: "cheap-provider", modelId: "big-output", selectedAt: null });
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);
		await hydrateSessionState(session, ctx.ctx);

		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(existsSync(`${getStatePath()}.v1.bak`)).toBe(true);
		expect(existsSync(`${getStatePath()}.v3.bak`)).toBe(false);
		const infos = ctx.notifications.filter((n) => n.type === "info");
		expect(infos).toHaveLength(2); // one v4 upgrade + one import
		expect(infos[0]?.message).toContain("version 4");
	});

	it("preserves proactiveThreshold through the migration", async () => {
		writeState({ version: 3, selection: null, proactiveThreshold: 0.7, updatedAt: "x" });
		const session = createSummariserSession();
		await hydrateSessionState(session, context().ctx);
		expect(session.proactiveThreshold).toBe(0.7);
		expect(readState()).toMatchObject({ version: STATE_VERSION, selection: null, proactiveThreshold: 0.7 });
	});

	it("quarantines a corrupt state file and reports it once", async () => {
		mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
		mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
		writeFileSync(getStatePath(), "{not json", "utf8");
		const session = createSummariserSession();
		const ctx = context();

		await hydrateSessionState(session, ctx.ctx);
		await hydrateSessionState(session, ctx.ctx);

		expect(session.selection).toBeUndefined();
		expect(ctx.notifications.filter((n) => n.type === "warning")).toHaveLength(1);
	});
});
