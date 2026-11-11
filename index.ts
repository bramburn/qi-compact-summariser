/**
 * qi-compact-summariser
 *
 * Routes compaction summarisation to a model chosen with `/compact-model`
 * instead of the active session model. The session keeps running on whatever
 * model the user picked; only the summary call is redirected.
 *
 * Install:
 *   qi install https://github.com/bramburn/qi-compact-summariser
 *   qi install ./qi-compact-summariser
 */

import type { ExtensionAPI } from "@bramburn/qi-coding-agent";
import { collectCandidates } from "./src/candidates.ts";
import { getArgumentCompletions, handleCompactModelCommand } from "./src/command.ts";
import { createSummariserSession } from "./src/session.ts";
import { handleSessionBeforeCompact } from "./src/summarise.ts";

export default function qiCompactSummariser(qi: ExtensionAPI): void {
	const session = createSummariserSession();

	qi.on("session_start", (_event, ctx) => {
		// Cache the registry snapshot so argument completions, which receive no
		// context, can list candidates.
		session.registry = ctx.modelRegistry;
		session.candidates = collectCandidates(ctx.modelRegistry);
	});

	qi.registerCommand("compact-model", {
		description: "Choose the model used to summarise context during compaction",
		getArgumentCompletions: (prefix) => getArgumentCompletions(prefix, session),
		handler: (args, ctx) => handleCompactModelCommand(args, ctx, session),
	});

	qi.on("session_before_compact", (event, ctx) => handleSessionBeforeCompact(event, ctx, session));
}
