/**
 * One-time v1/v2 -> v3 state-file migration (ADR-0007/0008).
 *
 * RUN ONLY FROM THE MAIN REPO CHECKOUT AFTER MERGE.
 * Safe to re-run: reports "already-v3" / "missing" without writing.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { runStateMigration } from "../src/config.ts";

const agentDir = process.env.QI_CODING_AGENT_DIR ?? join(homedir(), ".qi", "agent");
const statePath = join(agentDir, "extensions", "qi-compact-summariser", "state.json");

const result = await runStateMigration(statePath);
console.log(`migrate-state: ${result.outcome}${result.detail ? ` - ${result.detail}` : ""} (${statePath})`);

if (result.outcome === "quarantined") process.exitCode = 1;
