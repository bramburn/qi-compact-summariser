/**
 * Searchable model picker, mirroring qi's ModelSelectorComponent.
 *
 * Behaviour that must match qi:
 * - a live query string re-ranks candidates through fuzzyFilter over
 *   getModelSelectorSearchText (src/search.ts);
 * - ANY query change resets the highlight to row 0 - never clamp the previous
 *   index into the shorter result set (qi regression 7209);
 * - unavailable/unresolvable models are shown and marked, not dropped
 *   (qi regression 6949);
 * - Escape cancels without mutating persisted state.
 */

import { matchesKey, truncateToWidth } from "@bramburn/qi-tui";
import { type Candidate, candidateLabel, PICKER_VIEWPORT_ROWS, searchCandidates } from "./candidates.ts";

export interface ModelPickerOptions {
	/** Immutable full candidate list. */
	all: Candidate[];
	/** Called exactly once with the chosen candidate, or undefined on cancel. */
	done: (result: Candidate | undefined) => void;
	/** Rows rendered at once. Defaults to PICKER_VIEWPORT_ROWS. */
	viewportRows?: number;
	/** Initial query, e.g. from `/compact-model <query>`. */
	initialQuery?: string;
}

export class ModelPickerComponent {
	private readonly all: Candidate[];
	private visible: Candidate[];
	private query: string;
	private index = 0;
	private scroll = 0;
	private readonly viewportRows: number;
	private readonly done: (result: Candidate | undefined) => void;
	private closed = false;

	constructor(options: ModelPickerOptions) {
		this.all = options.all;
		this.visible = options.all;
		this.query = "";
		this.viewportRows = Math.max(1, options.viewportRows ?? PICKER_VIEWPORT_ROWS);
		this.done = options.done;
		if (options.initialQuery) {
			this.setQuery(options.initialQuery);
		}
	}

	/** Recompute the visible list. A query change always resets the highlight to row 0. */
	setQuery(next: string): void {
		this.query = next;
		this.visible = searchCandidates(this.all, next);
		this.index = 0;
		this.scroll = 0;
	}

	handleInput(data: string): void {
		try {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
				this.finish(undefined);
				return;
			}
			if (matchesKey(data, "enter")) {
				this.finish(this.visible[this.index]);
				return;
			}
			if (this.visible.length === 0) {
				if (matchesKey(data, "backspace")) {
					this.setQuery(this.query.slice(0, -1));
				}
				return;
			}
			if (matchesKey(data, "up")) {
				this.index = this.index === 0 ? this.visible.length - 1 : this.index - 1;
				this.follow();
				return;
			}
			if (matchesKey(data, "down")) {
				this.index = this.index === this.visible.length - 1 ? 0 : this.index + 1;
				this.follow();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.index = Math.max(0, this.index - this.viewportRows);
				this.follow();
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.index = Math.min(this.visible.length - 1, this.index + this.viewportRows);
				this.follow();
				return;
			}
			if (matchesKey(data, "backspace")) {
				this.setQuery(this.query.slice(0, -1));
				return;
			}
			if (isPrintable(data)) {
				this.setQuery(this.query + data);
			}
		} catch {
			// Input handlers must never throw; an unhandled key is a no-op.
		}
	}

	render(width: number): string[] {
		const header = truncateToWidth(
			`Compaction summariser model - ${this.visible.length} of ${this.all.length} - query: ${this.query || "(none)"} - type to filter, Esc to cancel`,
			width,
		);
		const lines: string[] = [header];

		if (this.visible.length === 0) {
			lines.push(truncateToWidth(" No matching models", width));
			return lines;
		}

		this.scroll = clampStart(this.index, this.scroll, this.visible.length, this.viewportRows);
		const end = Math.min(this.scroll + this.viewportRows, this.visible.length);
		for (let row = this.scroll; row < end; row++) {
			const candidate = this.visible[row];
			if (!candidate) continue;
			const marker = row === this.index ? "→ " : "  ";
			const text = `${marker}${candidateLabel(candidate)} [${candidate.api}]`;
			lines.push(truncateToWidth(text, width));
		}

		if (this.scroll > 0 || end < this.visible.length) {
			lines.push(truncateToWidth(` (${this.index + 1}/${this.visible.length})`, width));
		}
		return lines;
	}

	invalidate(): void {
		// No cached render state.
	}

	private follow(): void {
		this.scroll = clampStart(this.index, this.scroll, this.visible.length, this.viewportRows);
	}

	private finish(result: Candidate | undefined): void {
		if (this.closed) return;
		this.closed = true;
		this.done(result);
	}
}

/** Keep the highlighted row inside a centred scroll window. */
function clampStart(index: number, scroll: number, length: number, rows: number): number {
	const maxStart = Math.max(0, length - rows);
	const next = index < scroll ? index : index >= scroll + rows ? index - rows + 1 : scroll;
	return Math.min(Math.max(0, next), maxStart);
}

/** Single printable grapheme check. Rejects escape sequences and control bytes. */
function isPrintable(data: string): boolean {
	if (data.length === 0) return false;
	if (data.startsWith("\x1b")) return false;
	return !/[\u0000-\u001f\u007f]/.test(data);
}
