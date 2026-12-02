/**
 * Runtime-agnostic file primitives for the extension's state file.
 *
 * Uses only node:fs/promises, which Bun implements natively, so the extension
 * persists identically under Bun and Node >= 22.19. Replaces src/bun.ts
 * (ADR-0007). Writes are atomic: temp file in the same directory, then rename.
 */

import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** Total read: returns the full file text, or undefined only for ENOENT. */
export async function readTextIfExists(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Atomic replace: write a sibling temp file, then rename over the target. */
export async function writeTextAtomic(path: string, data: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		await writeFile(tmp, data, "utf8");
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

export async function deleteFile(path: string): Promise<void> {
	await rm(path, { force: true });
}
