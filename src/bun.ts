/**
 * Minimal typed surface for the Bun globals this extension uses.
 *
 * The repository's tsconfig intentionally does not pull in Bun's ambient types,
 * so the handful of APIs needed here are declared locally and read from
 * `globalThis`. qi runs on Bun; there is no Node fallback.
 */

interface BunFileHandle {
	exists(): Promise<boolean>;
	text(): Promise<string>;
	delete(): Promise<void>;
}

interface BunRuntime {
	file(path: string): BunFileHandle;
	write(path: string, data: string): Promise<number>;
}

const runtime = (globalThis as { Bun?: BunRuntime }).Bun;

function requireBun(): BunRuntime {
	if (!runtime) {
		throw new Error("qi-compact-summariser requires the Bun runtime");
	}
	return runtime;
}

export function bunFile(path: string): BunFileHandle {
	return requireBun().file(path);
}

export function bunWrite(path: string, data: string): Promise<number> {
	return requireBun().write(path, data);
}
