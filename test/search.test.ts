import { describe, expect, it } from "vitest";
import { getModelSearchText, getModelSelectorSearchText } from "../src/search.ts";

const item = { id: "gpt-5", provider: "openai", name: "GPT-5" };

describe("model search text (mirrors qi model-search.ts)", () => {
	it("pins the selector variant byte-for-byte so drift fails loudly", () => {
		expect(getModelSelectorSearchText(item)).toBe("openai openai/gpt-5 openai gpt-5 GPT-5");
	});

	it("pins the generic variant byte-for-byte", () => {
		expect(getModelSearchText(item)).toBe("gpt-5 openai openai/gpt-5 openai gpt-5 GPT-5");
	});

	it("omits the name segment when no name is set", () => {
		expect(getModelSelectorSearchText({ id: "x", provider: "p" })).toBe("p p/x p x");
	});

	it("keeps the bare id out of the leading position in the selector variant", () => {
		// This is the whole reason the two functions are not interchangeable.
		expect(getModelSelectorSearchText(item).startsWith("gpt-5")).toBe(false);
		expect(getModelSearchText(item).startsWith("gpt-5")).toBe(true);
	});
});
