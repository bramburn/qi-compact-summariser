import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { clearSelection, getStatePath, loadSelection, saveSelection, STATE_VERSION } = await import("../src/config.ts");

async function writeRaw(contents: string): Promise<void> {
	writeFileSync(getStatePath(), contents, "utf8");
}

function files(): string[] {
	return readdirSync(join(agentDir, "extensions", "qi-compact-summariser"));
}

beforeEach(async () => {
	await clearSelection();
});

describe("selection state", () => {
	it("reports no selection when the file is absent", async () => {
		const loaded = await loadSelection();
		expect(loaded.state).toEqual({ version: 3, selection: null, updatedAt: new Date(0).toISOString() });
		expect(loaded.problem).toBeUndefined();
		expect(loaded.migratedFrom).toBeUndefined();
		expect(existsSync(getStatePath())).toBe(false);
	});

	it("round-trips a saved selection as a v2 document", async () => {
		await saveSelection("openai", "gpt-5");
		const raw = JSON.parse(readFileSync(getStatePath(), "utf8"));
		expect(raw.version).toBe(STATE_VERSION);
		expect(raw.selection).toEqual({ provider: "openai", modelId: "gpt-5" });

		const loaded = await loadSelection();
		expect(loaded.state.selection).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(loaded.state.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(loaded.problem).toBeUndefined();
	});

	it("clears a saved selection", async () => {
		await saveSelection("openai", "gpt-5");
		await clearSelection();
		expect((await loadSelection()).state.selection).toBeNull();
	});

	it("quarantines malformed JSON and reports once per load", async () => {
		await saveSelection("openai", "gpt-5");
		await writeRaw("{not json");
		const loaded = await loadSelection();
		expect(loaded.state.selection).toBeNull();
		expect(loaded.problem).toContain("Could not parse");
		expect(loaded.problem).toContain(".corrupt-");
		expect(files().some((name) => name.startsWith("state.json.corrupt-"))).toBe(true);
	});

	it("quarantines an unsupported version", async () => {
		await writeRaw(JSON.stringify({ version: 99, selection: { provider: "openai", modelId: "gpt-5" } }));
		const loaded = await loadSelection();
		expect(loaded.state.selection).toBeNull();
		expect(loaded.problem).toContain("unsupported version");
	});

	it("quarantines a v2 document with an invalid selection", async () => {
		await writeRaw(JSON.stringify({ version: 2, selection: { provider: 7, modelId: "gpt-5" }, updatedAt: "x" }));
		const loaded = await loadSelection();
		expect(loaded.state.selection).toBeNull();
		expect(loaded.problem).toContain("selection must be");
	});

	it("quarantines a non-object document", async () => {
		await writeRaw("[1,2,3]");
		const loaded = await loadSelection();
		expect(loaded.state.selection).toBeNull();
		expect(loaded.problem).toContain("expected a JSON object");
	});

	it("never rewrites a valid v2 document on load", async () => {
		await saveSelection("openai", "gpt-5");
		const before = readFileSync(getStatePath(), "utf8");
		const first = await loadSelection();
		const second = await loadSelection();
		expect(readFileSync(getStatePath(), "utf8")).toBe(before);
		expect(second).toEqual(first);
	});

	it("does not leave a temp file behind", async () => {
		await saveSelection("openai", "gpt-5");
		const leftovers = files().filter((name) => name.includes(".tmp-"));
		expect(leftovers).toEqual([]);
	});
});
