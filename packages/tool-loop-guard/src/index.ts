// pi extension: tool-loop-guard
//
// Aborts a session whose agent calls the same tool name that does not exist
// in its own registry, three times in a row. A call to a nonexistent tool is
// a deterministic, unrecoverable failure — the agent-loop emits the literal
// `Tool <name> not found` text for it or, while codemode is enabled and the
// name is a tool only scripts can reach, the codemode direct-call text
// `Tool <name> is not available as a direct tool call: ...` (only these two
// are recognized), so unlike a live tool's runtime error (e.g. a failing bash
// command, which may legitimately differ or succeed across retries), an
// identical unknown-tool call can never succeed no matter how many times it
// is retried.
//
// Motivating incident (task 2026-07-13_llm-wiki-ingest-subagent-hang.md): a
// bash-less subagent was instructed by another extension to run a tool it did
// not have, retried the resulting failure 315 times, and never returned
// control to its parent turn. This guard is a cross-cutting backstop against
// that failure mode generally, independent of which extension/prompt caused
// the mismatched instruction.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CONSECUTIVE_THRESHOLD = 3;

interface GuardState {
	lastToolName: string;
	consecutive: number;
}

/**
 * True only for the two shapes the agent-loop produces when `toolCall.name`
 * does not resolve against the session's tool registry (agent-loop.ts
 * `prepareToolCall`): the exact `Tool <name> not found`, and the codemode
 * direct-call text whose prefix `Tool <name> is not available as a direct
 * tool call:` is matched (`directCallError` in pi coding-agent
 * codemode/tool.ts, passed through the agent loop's `missingToolError`).
 * Anything else — including a different error from a tool that DOES exist —
 * is a live tool's own behavior and is out of scope for this guard.
 */
export function isUnknownToolFailure(toolName: string, result: unknown): boolean {
	if (!result || typeof result !== "object") return false;
	const content = (result as { content?: unknown }).content;
	if (!Array.isArray(content) || content.length === 0) return false;
	const first = content[0] as { type?: string; text?: string } | undefined;
	if (first?.type !== "text" || typeof first.text !== "string") return false;
	return (
		first.text === `Tool ${toolName} not found` ||
		first.text.startsWith(`Tool ${toolName} is not available as a direct tool call:`)
	);
}

export function createToolLoopGuardExtension(): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		const state = new Map<string, GuardState>();

		pi.on("tool_execution_end", async (event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;

			if (!event.isError || !isUnknownToolFailure(event.toolName, event.result)) {
				// A success, or a live tool's own runtime error, breaks any run of
				// unknown-tool failures — reset instead of accumulating across it.
				state.delete(sid);
				return;
			}

			const prev = state.get(sid);
			const consecutive = prev && prev.lastToolName === event.toolName ? prev.consecutive + 1 : 1;

			if (consecutive < CONSECUTIVE_THRESHOLD) {
				state.set(sid, { lastToolName: event.toolName, consecutive });
				return;
			}

			state.delete(sid);
			const message =
				`[tool-loop-guard] aborting: "${event.toolName}" was called ${consecutive} times in a row ` +
				"and does not exist in this session's tool set — retrying it further cannot succeed.";
			console.warn(message);
			try {
				pi.sendMessage({ customType: "tool-loop-guard-abort", content: message, display: true }, {});
			} catch {
				// sendMessage unavailable in this context (e.g. non-interactive host) —
				// the console.warn above already made the abort visible.
			}
			ctx.abort();
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (sid) state.delete(sid);
		});
	};
}
