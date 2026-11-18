import { describe, expect, it } from "vitest";
import { type HostSettingsReader, readHostCompactionModel, refFromSetting } from "../src/host-setting.ts";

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
