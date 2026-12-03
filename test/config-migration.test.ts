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
	// Clean slate for every test; recreate the directory so writes land.
	rmSync(stateDir(), { recursive: true, force: true });
	mkdirSync(stateDir(), { recursive: true });
});

describe("migrateV1ToV2", () => {
	it("maps the flat v1 shape to v2 selection", () => {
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

describe("lazy v1 -> v2 migration", () => {
	it("upgrades the file, preserves the selection, and keeps a byte-identical backup", async () => {
		const original = writeV1();

		const loaded = await loadSelection();
		expect(loaded.migratedFrom).toBe(1);
		expect(loaded.problem).toBeUndefined();
		expect(loaded.state.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });

		const onDisk = JSON.parse(readFileSync(getStatePath(), "utf8"));
		expect(onDisk.version).toBe(3);
		expect(onDisk.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });
		expect(readFileSync(`${getStatePath()}.v1.bak`, "utf8")).toBe(original);
	});

	it("does not migrate twice and never rewrites a v2 file", async () => {
		writeV1();
		await loadSelection();
		const afterFirst = readFileSync(getStatePath(), "utf8");

		const second = await loadSelection();
		expect(second.migratedFrom).toBeUndefined();
		expect(readFileSync(getStatePath(), "utf8")).toBe(afterFirst);
		expect(files().filter((name) => name === "state.json.v1.bak")).toHaveLength(1);
	});

	it("treats a missing file as no migration and creates nothing", async () => {
		const loaded = await loadSelection();
		expect(loaded.migratedFrom).toBeUndefined();
		expect(loaded.problem).toBeUndefined();
		expect(loaded.state.selection).toBeNull();
		expect(() => readFileSync(getStatePath(), "utf8")).toThrow();
	});

	it("quarantines an unusable v1 document", async () => {
		writeV1({ version: 1, provider: 7, modelId: "x", selectedAt: null });
		const loaded = await loadSelection();
		expect(loaded.state.selection).toBeNull();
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

	it("migrates a v2 file to v3", async () => {
		writeFileSync(getStatePath(), JSON.stringify({ version: 2, selection: null, updatedAt: "x" }), "utf8");
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "migrated" });
		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(3);
	});

	it("reports migrated for a v1 file", async () => {
		writeV1();
		const result = await runStateMigration(getStatePath());
		expect(result.outcome).toBe("migrated");
		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(3);
	});

	it("reports quarantined for a corrupt file", async () => {
		writeFileSync(getStatePath(), "{not json", "utf8");
		const result = await runStateMigration(getStatePath());
		expect(result.outcome).toBe("quarantined");
		expect(result.detail).toContain("Could not parse");
	});
});
