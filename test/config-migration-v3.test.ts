import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-migration-v3-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { getStatePath, loadSelection, migrateV2ToV3, runStateMigration, saveSelection } = await import(
	"../src/config.ts"
);

const V2 = {
	version: 2,
	selection: { provider: "cheap-provider", modelId: "big-output" },
	updatedAt: "2026-12-01T00:00:00.000Z",
};

function writeV2(contents: unknown = V2): string {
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

describe("migrateV2ToV3", () => {
	it("carries selection and updatedAt forward", () => {
		expect(migrateV2ToV3(V2)).toEqual({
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

describe("lazy v2 -> v3 migration", () => {
	it("upgrades the file and keeps a byte-identical v2 backup", async () => {
		const original = writeV2();
		const loaded = await loadSelection();

		expect(loaded.migratedFrom).toBe(2);
		expect(loaded.problem).toBeUndefined();
		expect(loaded.state.version).toBe(3);
		expect(loaded.state.selection).toEqual({ provider: "cheap-provider", modelId: "big-output" });

		expect(JSON.parse(readFileSync(getStatePath(), "utf8")).version).toBe(3);
		expect(readFileSync(`${getStatePath()}.v2.bak`, "utf8")).toBe(original);
	});

	it("does not migrate twice or rewrite a v3 file", async () => {
		writeV2();
		await loadSelection();
		const afterFirst = readFileSync(getStatePath(), "utf8");
		const second = await loadSelection();
		expect(second.migratedFrom).toBeUndefined();
		expect(readFileSync(getStatePath(), "utf8")).toBe(afterFirst);
	});

	it("accepts a v3 document without proactiveThreshold and defaults at read time", async () => {
		writeFileSync(
			getStatePath(),
			JSON.stringify({ version: 3, selection: null, updatedAt: "2026-12-02T00:00:00.000Z" }),
			"utf8",
		);
		const loaded = await loadSelection();
		expect(loaded.problem).toBeUndefined();
		expect(loaded.state.proactiveThreshold).toBeUndefined();
	});

	it("quarantines a v3 document with an invalid proactiveThreshold", async () => {
		writeFileSync(
			getStatePath(),
			JSON.stringify({ version: 3, selection: null, proactiveThreshold: "soon", updatedAt: "x" }),
			"utf8",
		);
		const loaded = await loadSelection();
		expect(loaded.problem).toContain("proactiveThreshold must be a finite number");
		expect(files().some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
	});
});

describe("threshold persistence", () => {
	it("preserves a persisted proactiveThreshold when saving a selection", async () => {
		writeFileSync(
			getStatePath(),
			JSON.stringify({
				version: 3,
				selection: null,
				proactiveThreshold: 0.7,
				updatedAt: "2026-12-02T00:00:00.000Z",
			}),
			"utf8",
		);
		await saveSelection("openai", "gpt-5");
		const onDisk = JSON.parse(readFileSync(getStatePath(), "utf8"));
		expect(onDisk.proactiveThreshold).toBe(0.7);
		expect(onDisk.selection).toEqual({ provider: "openai", modelId: "gpt-5" });
	});
});

describe("runStateMigration on v3", () => {
	it("reports already-v3 without rewriting", async () => {
		writeFileSync(getStatePath(), JSON.stringify({ version: 3, selection: null, updatedAt: "x" }), "utf8");
		const before = readFileSync(getStatePath(), "utf8");
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "already-v3" });
		expect(readFileSync(getStatePath(), "utf8")).toBe(before);
	});

	it("reports missing without creating the directory", async () => {
		rmSync(stateDir(), { recursive: true, force: true });
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "missing" });
		expect(existsSync(stateDir())).toBe(false);
	});
});
