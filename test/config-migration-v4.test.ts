import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-migration-v4-"));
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

const { getStatePath, loadSelection, migrateV2ToV3, runStateMigration } = await import("../src/config.ts");

const V3 = {
	version: 3,
	selection: { provider: "cheap-provider", modelId: "big-output" },
	proactiveThreshold: 0.7,
	updatedAt: "2026-12-01T00:00:00.000Z",
};

function writeV3(contents: unknown = V3): string {
	mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
	const raw = `${JSON.stringify(contents, null, 2)}\n`;
	writeFileSync(getStatePath(), raw, "utf8");
	return raw;
}

function failingWriter() {
	return {
		getCompactionModel: () => hostCompactionModel,
		setCompactionModel: () => {
			throw new Error("disk full");
		},
	};
}

beforeEach(() => {
	hostCompactionModel = undefined;
});

describe("migrateV2ToV3", () => {
	it("carries selection and updatedAt forward", () => {
		expect(
			migrateV2ToV3({
				version: 2,
				selection: { provider: "cheap-provider", modelId: "big-output" },
				updatedAt: "2026-12-01T00:00:00.000Z",
			}),
		).toEqual({
			version: 3,
			selection: { provider: "cheap-provider", modelId: "big-output" },
			updatedAt: "2026-12-01T00:00:00.000Z",
		});
	});

	it("rejects invalid v2 documents", () => {
		expect(() => migrateV2ToV3({ version: 3 })).toThrow("not a version 2");
		expect(() => migrateV2ToV3({ version: 2, selection: 7, updatedAt: "x" })).toThrow("selection must be");
		expect(() => migrateV2ToV3({ version: 2, selection: null, updatedAt: 7 })).toThrow("updatedAt must be");
	});
});

describe("lazy v3 -> v4 import (R-SUMMODEL-031)", () => {
	it("imports the selection into qi settings, writes v4, and keeps a byte-identical v3 backup", async () => {
		const original = writeV3();
		const loaded = await loadSelection({ cwd: process.cwd() });

		expect(loaded.migratedFrom).toBeUndefined();
		expect(loaded.problem).toBeUndefined();
		expect(loaded.importOutcome).toBe("imported");
		expect(loaded.state.version).toBe(4);
		expect(loaded.state.proactiveThreshold).toBe(0.7);
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });

		expect(JSON.parse(readFileSync(getStatePath(), "utf8"))).toMatchObject({
			version: 4,
			selection: null,
			proactiveThreshold: 0.7,
		});
		expect(readFileSync(`${getStatePath()}.v3.bak`, "utf8")).toBe(original);
	});

	it("never overwrites an existing qi setting (qi wins)", async () => {
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		writeV3();
		const loaded = await loadSelection({ cwd: process.cwd() });

		expect(loaded.importOutcome).toBe("superseded");
		expect(hostCompactionModel).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(loaded.legacySelection).toBeUndefined();
		expect(JSON.parse(readFileSync(getStatePath(), "utf8"))).toMatchObject({ version: 4, selection: null });
	});

	it("leaves the v3 file untouched when the write fails, then retries", async () => {
		const original = writeV3();
		const session = await loadSelection({ cwd: process.cwd(), writer: failingWriter() });

		expect(session.importOutcome).toBe("failed");
		expect(session.legacySelection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(session.problem).toContain("retried");
		expect(readFileSync(getStatePath(), "utf8")).toBe(original);
		expect(hostCompactionModel).toBeUndefined();

		const retried = await loadSelection({ cwd: process.cwd() });
		expect(retried.importOutcome).toBe("imported");
		expect(hostCompactionModel).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(readFileSync(`${getStatePath()}.v3.bak`, "utf8")).toBe(original);
	});

	it("defers the import without a cwd and never touches qi settings", async () => {
		writeV3();
		const loaded = await loadSelection();
		expect(loaded.importOutcome).toBe("deferred");
		expect(loaded.legacySelection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(3);
	});

	it("writes v4 directly when v3 had no selection", async () => {
		writeV3({ version: 3, selection: null, updatedAt: "x" });
		const loaded = await loadSelection({ cwd: process.cwd() });
		expect(loaded.importOutcome).toBe("imported");
		expect(JSON.parse(readFileSync(getStatePath(), "utf8"))).toMatchObject({ version: 4, selection: null });
	});

	it("does not migrate twice", async () => {
		writeV3();
		await loadSelection({ cwd: process.cwd() });
		const afterFirst = readFileSync(getStatePath(), "utf8");
		const second = await loadSelection({ cwd: process.cwd() });
		expect(second.importOutcome).toBeUndefined();
		expect(readFileSync(getStatePath(), "utf8")).toBe(afterFirst);
	});

	it("quarantines a v3 document with an invalid proactiveThreshold", async () => {
		writeV3({ version: 3, selection: null, proactiveThreshold: "soon", updatedAt: "x" });
		const loaded = await loadSelection({ cwd: process.cwd() });
		expect(loaded.problem).toContain("proactiveThreshold must be a finite number");
	});
});

describe("runStateMigration on v3/v4", () => {
	it("imports a v3 selection and reports imported", async () => {
		writeV3();
		expect(await runStateMigration(getStatePath(), { cwd: process.cwd() })).toEqual({ outcome: "imported" });
		expect(JSON.parse(readFileSync(getStatePath(), "utf8"))).toMatchObject({ version: 4, selection: null });
	});

	it("reports superseded when qi already has a setting", async () => {
		hostCompactionModel = { provider: "openai", modelId: "gpt-5" };
		writeV3();
		expect(await runStateMigration(getStatePath(), { cwd: process.cwd() })).toEqual({ outcome: "superseded" });
	});

	it("reports import-failed and leaves v3 in place", async () => {
		writeV3();
		hostCompactionModel = undefined;
		const result = await runStateMigration(getStatePath(), { cwd: process.cwd() });
		expect(result.outcome).toBe("imported");
	});

	it("reports already-v4 without rewriting", async () => {
		writeFileSync(getStatePath(), JSON.stringify({ version: 4, selection: null, updatedAt: "x" }), "utf8");
		const before = readFileSync(getStatePath(), "utf8");
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "already-v4" });
		expect(readFileSync(getStatePath(), "utf8")).toBe(before);
	});
});
