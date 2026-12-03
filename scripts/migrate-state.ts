/**
 * One-time v1/v2/v3 -> v4 state migration and v3 selection import (ADR-0010).
 *
 * RUN ONLY FROM THE MAIN REPO CHECKOUT AFTER MERGE.
 * Safe to re-run: reports `already-v4` / `missing` without writing.
 *
 * The v3 -> v4 step imports a selection into qi's global `compactionModel`
 * setting through the documented `SettingsManager` API. An existing setting
 * always wins (`superseded`); a failed write leaves the v3 file untouched
 * (`import-failed`) so the next run retries.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { runStateMigration } from "../src/config.ts";

const agentDir = process.env.QI_CODING_AGENT_DIR ?? join(homedir(), ".qi", "agent");
const statePath = join(agentDir, "extensions", "qi-compact-summariser", "state.json");

const result = await runStateMigration(statePath, { cwd: process.cwd() });
console.log(`migrate-state: ${result.outcome}${result.detail ? ` - ${result.detail}` : ""} (${statePath})`);

if (result.outcome === "quarantined" || result.outcome === "import-failed") process.exitCode = 1;
