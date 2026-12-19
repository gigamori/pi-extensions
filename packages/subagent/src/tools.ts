/**
 * Tool name resolution for agent-def `tools:`.
 *
 * The alias table, specifier handling and widening warnings live in
 * @gigamori/pi-child-session-core (decision 19) so subagent and skill-fork resolve
 * declarations identically; this module keeps only the package's public
 * convenience wrapper.
 */

import { formatWidenedToolWarnings, resolveDeclaredTools } from "@gigamori/pi-child-session-core";

/**
 * Resolve declared names to canonical pi BUILT-IN tool names.
 *
 * Non-built-in names are warned and dropped — no silent fallback to the full
 * set when some or all entries are unresolved (avoids implicit permission
 * expansion). A Claude Code argument specifier resolves to its leading name
 * (`Bash(git:*)` → `bash`, decision 19); that widening is warned here too, so
 * this entry point never expands a grant silently. Callers that need the
 * warnings on their own channel (the child-session path routes them into the
 * fork/subagent result) should use `resolveDeclaredTools` +
 * `formatWidenedToolWarnings` directly.
 */
export function resolveTools(toolNames: string[] | undefined): string[] {
	const { tools, customNames, widened } = resolveDeclaredTools(toolNames);

	if (customNames.length > 0) {
		console.warn(`[subagent] unresolved tool names: ${customNames.join(", ")} — ignored`);
	}
	for (const line of formatWidenedToolWarnings(widened, tools)) {
		console.warn(`[subagent] ${line}`);
	}

	return tools;
}
