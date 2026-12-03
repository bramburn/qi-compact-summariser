import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-migration-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { getStatePath, loadSelection, migrateV1ToV2, runStateMigration } = await import("../src/config.ts");

const V1 = {
	version: 1,
	provider: "cheap-provider",
	modelId: "big-output",
	selectedAt: "2026-11-01T10:00:00.000Z",
};

function writeV1(contents: unknown = V1): string {
	const raw = JSON.stringify(contents, null, 2);
	writeFileSync(getStatePath(), raw, "utf8");
	return raw;
}

function stateDir(): string {
	return join(agentDir, "extensions", "qi-compact-summariser");
}

function files(): string[] {
	return readdirSync(stateDir());
}

beforeEach(() => {
	rmSync(stateDir(), { recursive: true, force: true });
	mkdirSync(stateDir(), { recursive: true });
});

describe("migrateV1ToV2", () => {
	it("maps the flat v1 shape to a v2 selection", () => {
		expect(migrateV1ToV2(V1)).toEqual({
			version: 2,
			selection: { provider: "cheap-provider", modelId: "big-output" },
			updatedAt: "2026-11-01T10:00:00.000Z",
		});
	});

	it("maps an empty v1 selection to null", () => {
		expect(migrateV1ToV2({ version: 1, provider: null, modelId: null, selectedAt: null }).selection).toBeNull();
	});

	it("rejects shapes that are not a usable v1 document", () => {
		expect(() => migrateV1ToV2({ version: 1, provider: 7, modelId: "x", selectedAt: null })).toThrow(
			"provider must be a string",
		);
		expect(() => migrateV1ToV2({ version: 2 })).toThrow("not a version 1");
		expect(() => migrateV1ToV2("nope")).toThrow("not a version 1");
	});
});

describe("lazy v1 -> v4 migration", () => {
	it("defers without a cwd and leaves the original file untouched", async () => {
		const original = writeV1();

		const loaded = await loadSelection();
		expect(loaded.migratedFrom).toBe(1);
		expect(loaded.problem).toBeUndefined();
		expect(loaded.importOutcome).toBe("deferred");
		expect(loaded.legacySelection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(readFileSync(getStatePath(), "utf8")).toBe(original);
		expect(existsSync(`${getStatePath()}.v1.bak`)).toBe(false);
	});

	it("imports the selection into qi settings when given a cwd and writer", async () => {
		writeV1();
		let written: { provider: string; modelId: string } | undefined;
		const writer = {
			getCompactionModel: () => undefined,
			setCompactionModel: (model: { provider: string; modelId: string } | undefined) => {
				written = model;
			},
			flush: async () => {},
			drainErrors: () => [],
		};

		const loaded = await loadSelection({ cwd: process.cwd(), writer });
		expect(written).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(loaded.importOutcome).toBe("imported");
		expect(loaded.legacySelection).toBeUndefined();
	});

	it("does not migrate twice", async () => {
		writeV1();
		let written: { provider: string; modelId: string } | undefined;
		const writer = {
			getCompactionModel: () => undefined,
			setCompactionModel: (model: { provider: string; modelId: string } | undefined) => {
				written = model;
			},
		};
		await loadSelection({ cwd: process.cwd(), writer });
		const afterFirst = readFileSync(getStatePath(), "utf8");

		const second = await loadSelection({ cwd: process.cwd(), writer });
		expect(second.migratedFrom).toBeUndefined();
		expect(readFileSync(getStatePath(), "utf8")).toBe(afterFirst);
		expect(files().filter((name) => name === "state.json.v1.bak")).toHaveLength(1);
		expect(written).toEqual({ provider: "cheap-provider", modelId: "big-output" });
	});

	it("treats a missing file as no migration and creates nothing", async () => {
		const loaded = await loadSelection();
		expect(loaded.migratedFrom).toBeUndefined();
		expect(loaded.problem).toBeUndefined();
		expect(loaded.state.version).toBe(4);
		expect(() => readFileSync(getStatePath(), "utf8")).toThrow();
	});

	it("quarantines an unusable v1 document", async () => {
		writeV1({ version: 1, provider: 7, modelId: "x", selectedAt: null });
		const loaded = await loadSelection();
		expect(loaded.problem).toContain("provider must be a string");
		expect(files().some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
	});
});

describe("runStateMigration", () => {
	it("reports missing without writing", async () => {
		rmSync(stateDir(), { recursive: true, force: true });
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "missing" });
		expect(existsSync(stateDir())).toBe(false);
	});

	it("migrates a v2 file to v4", async () => {
		writeFileSync(getStatePath(), JSON.stringify({ version: 2, selection: null, updatedAt: "x" }), "utf8");
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "migrated" });
		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(4);
	});

	it("reports migrated for a v1 file when a writer is supplied", async () => {
		writeV1();
		const writer = {
			getCompactionModel: () => undefined,
			setCompactionModel: () => {},
		};
		const result = await runStateMigration(getStatePath(), { cwd: process.cwd(), writer });
		expect(result.outcome).toBe("imported");
		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(4);
		expect(readFileSync(`${getStatePath()}.v1.bak`, "utf8")).toBe(JSON.stringify(V1, null, 2));
	});

	it("reports quarantined for a corrupt file", async () => {
		writeFileSync(getStatePath(), "{not json", "utf8");
		const result = await runStateMigration(getStatePath());
		expect(result.outcome).toBe("quarantined");
		expect(result.detail).toContain("Could not parse");
	});
});
