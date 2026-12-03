import { describe, expect, it } from "vitest";
import {
	type HostSettingsReader,
	readHostCompactionModel,
	refFromSetting,
	writeHostCompactionModel,
} from "../src/host-setting.ts";

function reader(value: unknown): HostSettingsReader {
	return { getCompactionModel: () => value as { provider: string; modelId: string } | undefined };
}

const ctx = { cwd: process.cwd() };

describe("refFromSetting", () => {
	it("normalises the host's object shape into a ref", () => {
		expect(refFromSetting({ provider: " openai ", modelId: " gpt-5 " })).toBe("openai/gpt-5");
	});

	it("returns undefined for a missing, blank, or malformed setting", () => {
		expect(refFromSetting(undefined)).toBeUndefined();
		expect(refFromSetting(null)).toBeUndefined();
		expect(refFromSetting("openai/gpt-5")).toBeUndefined();
		expect(refFromSetting({ provider: "openai" })).toBeUndefined();
		expect(refFromSetting({ provider: " ", modelId: "gpt-5" })).toBeUndefined();
		expect(refFromSetting({ provider: "openai", modelId: 5 })).toBeUndefined();
	});
});

describe("readHostCompactionModel", () => {
	it("returns undefined when qi has no setting", () => {
		expect(readHostCompactionModel(ctx, reader(undefined))).toBeUndefined();
	});

	it("returns undefined when the settings manager throws", () => {
		const throwing: HostSettingsReader = {
			getCompactionModel: () => {
				throw new Error("unreadable settings");
			},
		};
		expect(readHostCompactionModel(ctx, throwing)).toBeUndefined();
	});

	it("returns the trimmed ref for a valid setting", () => {
		expect(readHostCompactionModel(ctx, reader({ provider: "openai", modelId: "gpt-5-mini" }))).toBe(
			"openai/gpt-5-mini",
		);
	});
});

describe("writeHostCompactionModel", () => {
	function fakeWriter() {
		const state: {
			value: { provider: string; modelId: string } | undefined;
			errors: { scope: "global" | "project"; path?: string; error: Error }[];
		} = { value: undefined, errors: [] };
		const writer: import("../src/host-setting.ts").HostSettingsWriter = {
			getCompactionModel: () => state.value,
			setCompactionModel: (model) => {
				state.value = model;
			},
			flush: async () => {},
			drainErrors: () => state.errors.splice(0),
		};
		return { writer, state };
	}

	it("sets and clears the documented setting", async () => {
		const { writer, state } = fakeWriter();
		expect(await writeHostCompactionModel(ctx, { provider: "openai", modelId: "gpt-5" }, writer)).toEqual({
			ok: true,
		});
		expect(state.value).toEqual({ provider: "openai", modelId: "gpt-5" });

		expect(await writeHostCompactionModel(ctx, undefined, writer)).toEqual({ ok: true });
		expect(state.value).toBeUndefined();
	});

	it("reports a pre-existing settings load error instead of a silent no-op", async () => {
		const { writer, state } = fakeWriter();
		state.errors.push({ scope: "global", error: new Error("invalid settings JSON") });
		const result = await writeHostCompactionModel(ctx, { provider: "openai", modelId: "gpt-5" }, writer);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("invalid settings JSON");
		expect(state.value).toBeUndefined();
	});

	it("reports a writer error", async () => {
		const writer: import("../src/host-setting.ts").HostSettingsWriter = {
			getCompactionModel: () => undefined,
			setCompactionModel: () => {
				throw new Error("read-only settings");
			},
		};
		const result = await writeHostCompactionModel(ctx, { provider: "openai", modelId: "gpt-5" }, writer);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("read-only settings");
	});

	it("reports an error recorded during flush", async () => {
		const { writer, state } = fakeWriter();
		writer.flush = async () => {
			state.errors.push({ scope: "global", path: "/tmp/settings.json", error: new Error("EACCES") });
		};
		const result = await writeHostCompactionModel(ctx, { provider: "openai", modelId: "gpt-5" }, writer);
		expect(result.ok).toBe(false);
		expect(result.error).toContain("EACCES");
		expect(result.error).toContain("/tmp/settings.json");
	});
});
