/**
 * hook-stdin: Pi event data → CC-shaped stdin JSON (§4's synthesis table).
 *
 * Takes primitives (session id, transcript path, cwd, plus each event's own
 * fields) rather than `ctx`/the Pi event object — §4's "Pi 出所" column is a
 * sourcing note for the caller (handlers.ts, S3), not a demand that this
 * module reach into `ctx` itself. Keeps this module import-free and its
 * unit tests fixture-free.
 *
 * `cwd` and `hook_event_name` are included on every row per §4's table even
 * though most individual vendored hooks do not read them via `.get()` —
 * they are still part of CC's real per-hook envelope (confirmed by
 * vendor/taskflow/hooks/precompact_flush.py's own measured-payload comment,
 * lines 22-25). `prompt_id`, also part of that measured payload, is
 * deliberately NOT included: §4's table omits it, and no vendored hook
 * reads it.
 */

export interface HookStdinCommon {
	sessionId: string;
	transcriptPath: string;
	cwd: string;
}

function commonFields(common: HookStdinCommon, hookEventName: string): Record<string, unknown> {
	return {
		session_id: common.sessionId,
		transcript_path: common.transcriptPath,
		cwd: common.cwd,
		hook_event_name: hookEventName,
	};
}

export function buildUserPromptSubmitStdin(common: HookStdinCommon, prompt: string): Record<string, unknown> {
	return { ...commonFields(common, "UserPromptSubmit"), prompt };
}

export function buildToolUseStdin(
	common: HookStdinCommon,
	hookEventName: "PreToolUse" | "PostToolUse",
	ccToolName: string,
	ccToolInput: Record<string, unknown>,
): Record<string, unknown> {
	return { ...commonFields(common, hookEventName), tool_name: ccToolName, tool_input: ccToolInput };
}

export function buildSessionStartCompactStdin(common: HookStdinCommon): Record<string, unknown> {
	return { ...commonFields(common, "SessionStart"), source: "compact" };
}

/** `event.reason === "manual" ? "manual" : "auto"`; `event.customInstructions ?? ""` (§4 PreCompact row). */
export function buildPreCompactStdin(
	common: HookStdinCommon,
	reason: "manual" | "threshold" | "overflow",
	customInstructions: string | undefined,
): Record<string, unknown> {
	return {
		...commonFields(common, "PreCompact"),
		trigger: reason === "manual" ? "manual" : "auto",
		custom_instructions: customInstructions ?? "",
	};
}

/** Structural subset of AgentMessage — avoids depending on a type this package does not re-export. */
export interface AssistantTextMessage {
	role: string;
	content: readonly { type: string; text?: string }[];
}

/** §4 Stop row: "末尾assistant のtext block連結" — the last assistant message's text blocks, joined. */
function extractLastAssistantText(messages: readonly AssistantTextMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant") {
			return message.content
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text ?? "")
				.join("");
		}
	}
	return "";
}

export function buildStopStdin(
	common: HookStdinCommon,
	messages: readonly AssistantTextMessage[],
): Record<string, unknown> {
	return {
		...commonFields(common, "Stop"),
		last_assistant_message: extractLastAssistantText(messages),
		stop_hook_active: false,
	};
}
