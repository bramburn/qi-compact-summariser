import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-"));

vi.mock("@bramburn/qi-coding-agent", () => ({
	getAgentDir: () => agentDir,
	CONFIG_DIR_NAME: ".qi",
}));

const { clearSelection, getStatePath, loadSelection, saveSelection } = await import("../src/config.ts");

async function writeRaw(contents: string): Promise<void> {
	writeFileSync(getStatePath(), contents, "utf8");
}

beforeEach(async () => {
	await clearSelection();
});

describe("selection state", () => {
	it("reports no selection when the file is absent", async () => {
		const loaded = await loadSelection();
		expect(loaded.state.provider).toBeNull();
		expect(loaded.problem).toBeUndefined();
	});

	it("round-trips a saved selection", async () => {
		await saveSelection("openai", "gpt-5");
		const loaded = await loadSelection();
		expect(loaded.state).toMatchObject({ provider: "openai", modelId: "gpt-5" });
		expect(loaded.state.selectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	it("clears a saved selection", async () => {
		await saveSelection("openai", "gpt-5");
		await clearSelection();
		expect((await loadSelection()).state.provider).toBeNull();
	});

	it("degrades to no selection on malformed JSON", async () => {
		await saveSelection("openai", "gpt-5");
		await writeRaw("{not json");
		const loaded = await loadSelection();
		expect(loaded.state.provider).toBeNull();
		expect(loaded.problem).toContain("Could not parse");
	});

	it("degrades to no selection on an unsupported version", async () => {
		await writeRaw(JSON.stringify({ version: 99, provider: "openai", modelId: "gpt-5", selectedAt: null }));
		const loaded = await loadSelection();
		expect(loaded.state.provider).toBeNull();
		expect(loaded.problem).toContain("unsupported version");
	});

	it("degrades to no selection on wrong field types", async () => {
		await writeRaw(JSON.stringify({ version: 1, provider: 7, modelId: "gpt-5", selectedAt: null }));
		const loaded = await loadSelection();
		expect(loaded.state.provider).toBeNull();
		expect(loaded.problem).toContain("provider must be a string");
	});

	it("degrades to no selection on a non-object document", async () => {
		await writeRaw("[1,2,3]");
		const loaded = await loadSelection();
		expect(loaded.state.provider).toBeNull();
		expect(loaded.problem).toContain("expected a JSON object");
	});

	it("does not leave a temp file behind", async () => {
		await saveSelection("openai", "gpt-5");
		const leftovers = readdirSync(join(agentDir, "extensions", "qi-compact-summariser")).filter((name) =>
			name.endsWith(".tmp"),
		);
		expect(leftovers).toEqual([]);
	});
});
