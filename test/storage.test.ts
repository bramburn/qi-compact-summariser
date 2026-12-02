import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteFile, fileExists, readTextIfExists, writeTextAtomic } from "../src/storage.ts";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "qi-compact-summariser-storage-"));
});

describe("readTextIfExists", () => {
	it("returns the file contents", async () => {
		const path = join(dir, "file.txt");
		writeFileSync(path, "hello", "utf8");
		expect(await readTextIfExists(path)).toBe("hello");
	});

	it("returns undefined only for ENOENT", async () => {
		expect(await readTextIfExists(join(dir, "missing.txt"))).toBeUndefined();
	});

	it("rethrows other read errors", async () => {
		const path = join(dir, "a-directory");
		mkdirSync(path);
		await expect(readTextIfExists(path)).rejects.toThrow();
	});
});

describe("writeTextAtomic", () => {
	it("creates parent directories and round-trips", async () => {
		const path = join(dir, "nested", "deeper", "state.json");
		await writeTextAtomic(path, "contents");
		expect(readFileSync(path, "utf8")).toBe("contents");
		expect(await fileExists(path)).toBe(true);
	});

	it("leaves no temp residue on success", async () => {
		const path = join(dir, "state.json");
		await writeTextAtomic(path, "one");
		await writeTextAtomic(path, "two");
		const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
		expect(leftovers).toEqual([]);
		expect(readFileSync(path, "utf8")).toBe("two");
	});

	it("overwrites an existing file (rename-over-existing)", async () => {
		const path = join(dir, "state.json");
		writeFileSync(path, "old");
		await writeTextAtomic(path, "new");
		expect(readFileSync(path, "utf8")).toBe("new");
	});

	it("keeps the original intact and cleans up the temp file when the rename fails", async () => {
		const path = join(dir, "state.json");
		writeFileSync(path, "original");

		vi.resetModules();
		vi.doMock("node:fs/promises", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:fs/promises")>();
			return {
				...actual,
				rename: async () => {
					throw new Error("rename failed");
				},
			};
		});
		const storage = await import("../src/storage.ts");
		await expect(storage.writeTextAtomic(path, "replacement")).rejects.toThrow("rename failed");
		vi.doUnmock("node:fs/promises");
		vi.resetModules();

		expect(readFileSync(path, "utf8")).toBe("original");
		const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
		expect(leftovers).toEqual([]);
	});
});

describe("deleteFile", () => {
	it("deletes an existing file and tolerates a missing one", async () => {
		const path = join(dir, "state.json");
		writeFileSync(path, "x");
		await deleteFile(path);
		expect(await fileExists(path)).toBe(false);
		await expect(deleteFile(path)).resolves.toBeUndefined();
	});
});
