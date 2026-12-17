import { beforeEach } from "vitest";

/**
 * Tests must never depend on the developer machine's ScaleDown credentials.
 * The production default is "direct when a key resolves"; tests opt out unless
 * they explicitly exercise the direct route (ADR-0013).
 */
beforeEach(() => {
	process.env.QI_SCALEDOWN_DIRECT = "off";
	delete process.env.SCALEDOWN_API_KEY;
	delete process.env.QI_SCALEDOWN_API_KEY;
	delete process.env.QI_SCALEDOWN_CHUNK_FLOOR;
});
