import { visibleWidth } from "@bramburn/qi-tui";
import { describe, expect, it } from "vitest";
import { type Candidate, collectCandidates, PICKER_VIEWPORT_ROWS } from "../src/candidates.ts";
import { ModelPickerComponent } from "../src/picker.ts";
import { fakeModel, fakeRegistry } from "./helpers.ts";

function makePicker(models: Parameters<typeof fakeRegistry>[0]["models"], viewportRows?: number) {
	const all = collectCandidates(fakeRegistry({ models }).registry);
	const results: (Candidate | undefined)[] = [];
	const component = new ModelPickerComponent({
		all,
		done: (result) => results.push(result),
		viewportRows,
	});
	return { all, results, component };
}

function renderText(component: ModelPickerComponent, width = 400): string {
	return component.render(width).join("\n");
}

function highlightedLine(component: ModelPickerComponent, width = 400): string | undefined {
	return component.render(width).find((line) => line.startsWith("→ "));
}

function typeText(component: ModelPickerComponent, text: string): void {
	for (const char of text) component.handleInput(char);
}

describe("ModelPickerComponent search", () => {
	it("resets the highlight to row 0 on every filter change (qi regression 7209)", () => {
		const { all, component } = makePicker([
			fakeModel("alpha", "alpha-1"),
			fakeModel("alpha", "alpha-2"),
			fakeModel("alpha", "alpha-3"),
			fakeModel("beta", "beta-1"),
		]);

		// Move the highlight down three rows first.
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		expect(highlightedLine(component)).toContain("beta/beta-1");

		typeText(component, "alpha");
		const rendered = renderText(component);
		expect(rendered).not.toContain("beta-1");
		// First filtered candidate is alpha-1, not the stale clamped row.
		expect(highlightedLine(component)).toContain("alpha/alpha-1");

		// Typing another matching character keeps the highlight on row 0.
		component.handleInput("2");
		expect(highlightedLine(component)).toContain("alpha/alpha-2");
		expect(all.length).toBe(4);
	});

	it("widens on backspace and restores the full default order when cleared", () => {
		const { all, component } = makePicker([
			fakeModel("beta", "small", { maxTokens: 4_096 }),
			fakeModel("alpha", "big", { maxTokens: 32_000 }),
		]);

		typeText(component, "alpha");
		expect(renderText(component)).toContain("1 of 2");

		for (let index = 0; index < "alpha".length; index++) component.handleInput("\x7f");
		const rendered = renderText(component);
		expect(rendered).toContain("2 of 2");
		const refs = all.map((candidate) => candidate.ref);
		expect(refs).toEqual(["alpha/big", "beta/small"]);
		expect(highlightedLine(component)).toContain("alpha/big");
	});
});

describe("ModelPickerComponent resolution", () => {
	it("resolves the highlighted candidate on Enter exactly once", () => {
		const { all, results, component } = makePicker([fakeModel("p", "only")]);
		component.handleInput("\r");
		component.handleInput("\r");
		expect(results).toHaveLength(1);
		expect(results[0]).toBe(all[0]);
	});

	it("resolves undefined on Escape and does not resolve a candidate", () => {
		const { results, component } = makePicker([fakeModel("p", "only")]);
		component.handleInput("\x1b");
		component.handleInput("\r");
		expect(results).toEqual([undefined]);
	});

	it("ignores unknown input without throwing or changing state", () => {
		const { component } = makePicker([fakeModel("p", "only")]);
		const before = renderText(component);
		expect(() => component.handleInput("\x1bOP")).not.toThrow();
		expect(renderText(component)).toBe(before);
	});
});

describe("ModelPickerComponent render", () => {
	it("marks the highlighted row and reports N of M", () => {
		const { component } = makePicker([fakeModel("p", "one"), fakeModel("p", "two")]);
		const rendered = renderText(component);
		expect(rendered).toContain("2 of 2");
		expect(highlightedLine(component)).toContain("p/one");
		expect(rendered).toContain("[openai-completions]");
	});

	it("never emits a line wider than the viewport", () => {
		const { component } = makePicker([
			fakeModel("very-long-provider-name", "very-long-model-identifier-with-many-segments"),
			fakeModel("another-provider", "another-long-identifier"),
		]);
		for (const width of [20, 40, 80, 120]) {
			for (const line of component.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it("shows an empty-state line when nothing matches", () => {
		const { component } = makePicker([fakeModel("p", "one")]);
		typeText(component, "zzzzz");
		expect(renderText(component)).toContain("No matching models");
	});
});

describe("ModelPickerComponent navigation", () => {
	it("moves by a page and clamps at the end", () => {
		const models = Array.from({ length: 30 }, (_, index) => fakeModel("p", `m-${String(index).padStart(2, "0")}`));
		const { all, component } = makePicker(models);

		component.handleInput("\x1b[6~");
		expect(highlightedLine(component)).toContain(all[PICKER_VIEWPORT_ROWS]!.ref);

		for (let index = 0; index < 10; index++) component.handleInput("\x1b[6~");
		expect(highlightedLine(component)).toContain(all[all.length - 1]!.ref);

		component.handleInput("\x1b[5~");
		expect(highlightedLine(component)).toContain(all[all.length - 1 - PICKER_VIEWPORT_ROWS]!.ref);
	});
});
