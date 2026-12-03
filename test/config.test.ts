import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { clearSelection, getStatePath, loadSelection, runStateMigration, STATE_VERSION } = await import(
	"../src/config.ts"
);

async function writeRaw(contents: string): Promise<void> {
	mkdirSync(join(agentDir, "extensions", "qi-compact-summariser"), { recursive: true });
	writeFileSync(getStatePath(), contents, "utf8");
}

function files(): string[] {
	return readdirSync(join(agentDir, "extensions", "qi-compact-summariser"));
}

beforeEach(async () => {
	await clearSelection();
});

describe("state v4", () => {
	it("reports an empty state when the file is absent, and creates nothing", async () => {
		const loaded = await loadSelection();
		expect(loaded.state).toEqual({ version: 4, updatedAt: new Date(0).toISOString() });
		expect(loaded.problem).toBeUndefined();
		expect(loaded.migratedFrom).toBeUndefined();
		expect(existsSync(getStatePath())).toBe(false);
	});

	it("accepts a valid v4 document and never rewrites it", async () => {
		const raw = `${JSON.stringify({ version: 4, selection: null, proactiveThreshold: 0.75, updatedAt: "2026-01-01T00:00:00.000Z" })}\n`;
		await writeRaw(raw);
		const first = await loadSelection();
		const second = await loadSelection();
		expect(first.state).toEqual({
			version: 4,
			proactiveThreshold: 0.75,
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		expect(second).toEqual(first);
		expect(readFileSync(getStatePath(), "utf8")).toBe(raw);
	});

	it("rejects a v4 document that still carries a selection", async () => {
		await writeRaw(
			JSON.stringify({ version: 4, selection: { provider: "openai", modelId: "gpt-5" }, updatedAt: "x" }),
		);
		const loaded = await loadSelection();
		expect(loaded.problem).toContain("version 4 selection must be null");
		expect(files().some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
	});

	it("quarantines malformed JSON", async () => {
		await writeRaw("{not json");
		const loaded = await loadSelection();
		expect(loaded.problem).toContain("Could not parse");
		expect(loaded.problem).toContain(".corrupt-");
	});

	it("quarantines an unsupported version", async () => {
		await writeRaw(JSON.stringify({ version: 99, selection: null }));
		expect((await loadSelection()).problem).toContain("unsupported version");
	});

	it("quarantines a non-object document", async () => {
		await writeRaw("[1,2,3]");
		expect((await loadSelection()).problem).toContain("expected a JSON object");
	});

	it("quarantines an invalid proactiveThreshold", async () => {
		await writeRaw(JSON.stringify({ version: 4, selection: null, proactiveThreshold: "soon", updatedAt: "x" }));
		expect((await loadSelection()).problem).toContain("proactiveThreshold must be a finite number");
	});

	it("does not leave a temp file behind", async () => {
		await writeRaw(JSON.stringify({ version: 4, selection: null, updatedAt: "x" }));
		await loadSelection();
		expect(files().filter((name) => name.includes(".tmp-"))).toEqual([]);
	});
});

describe("runStateMigration on v4", () => {
	it("reports missing without writing", async () => {
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "missing" });
	});

	it("reports already-v4 without rewriting", async () => {
		const raw = JSON.stringify({ version: STATE_VERSION, selection: null, updatedAt: "x" });
		await writeRaw(raw);
		expect(await runStateMigration(getStatePath())).toEqual({ outcome: "already-v4" });
		expect(readFileSync(getStatePath(), "utf8")).toBe(raw);
	});
});
