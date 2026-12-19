import { describe, expect, it } from "vitest";
import {
	buildPreCompactStdin,
	buildSessionStartCompactStdin,
	buildStopStdin,
	buildToolUseStdin,
	buildUserPromptSubmitStdin,
	type HookStdinCommon,
} from "../src/hook-stdin.js";

const COMMON: HookStdinCommon = { sessionId: "sid-1", transcriptPath: "/tmp/transcript.jsonl", cwd: "/tmp/project" };

describe("buildUserPromptSubmitStdin", () => {
	it("carries the common envelope and the prompt", () => {
		expect(buildUserPromptSubmitStdin(COMMON, "hello")).toEqual({
			session_id: "sid-1",
			transcript_path: "/tmp/transcript.jsonl",
			cwd: "/tmp/project",
			hook_event_name: "UserPromptSubmit",
			prompt: "hello",
		});
	});
});

describe("buildToolUseStdin", () => {
	it("carries the tool name and input under PreToolUse", () => {
		expect(buildToolUseStdin(COMMON, "PreToolUse", "Write", { file_path: "a.md" })).toEqual({
			session_id: "sid-1",
			transcript_path: "/tmp/transcript.jsonl",
			cwd: "/tmp/project",
			hook_event_name: "PreToolUse",
			tool_name: "Write",
			tool_input: { file_path: "a.md" },
		});
	});

	it("carries the tool name and input under PostToolUse", () => {
		const stdin = buildToolUseStdin(COMMON, "PostToolUse", "Bash", { command: "ls" });
		expect(stdin.hook_event_name).toBe("PostToolUse");
		expect(stdin.tool_name).toBe("Bash");
		expect(stdin.tool_input).toEqual({ command: "ls" });
	});
});

describe("buildSessionStartCompactStdin", () => {
	it("fixes the source to compact", () => {
		expect(buildSessionStartCompactStdin(COMMON)).toEqual({
			session_id: "sid-1",
			transcript_path: "/tmp/transcript.jsonl",
			cwd: "/tmp/project",
			hook_event_name: "SessionStart",
			source: "compact",
		});
	});
});

describe("buildPreCompactStdin", () => {
	it("maps a manual reason to a manual trigger", () => {
		expect(buildPreCompactStdin(COMMON, "manual", "keep X")).toMatchObject({
			trigger: "manual",
			custom_instructions: "keep X",
		});
	});

	it("maps a threshold reason to an auto trigger and defaults instructions to empty", () => {
		expect(buildPreCompactStdin(COMMON, "threshold", undefined)).toMatchObject({
			trigger: "auto",
			custom_instructions: "",
		});
	});

	it("maps an overflow reason to an auto trigger", () => {
		expect(buildPreCompactStdin(COMMON, "overflow", undefined)).toMatchObject({ trigger: "auto" });
	});
});

describe("buildStopStdin", () => {
	it("concatenates the trailing assistant message's text blocks", () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			{
				role: "assistant",
				content: [{ type: "text", text: "a" }, { type: "thinking" }, { type: "text", text: "b" }],
			},
		];
		const stdin = buildStopStdin(COMMON, messages);
		expect(stdin.last_assistant_message).toBe("ab");
		expect(stdin.stop_hook_active).toBe(false);
	});

	it("finds the last assistant message even when it is not the final message", () => {
		const messages = [
			{ role: "assistant", content: [{ type: "text", text: "first" }] },
			{ role: "user", content: [{ type: "text", text: "hi" }] },
		];
		expect(buildStopStdin(COMMON, messages).last_assistant_message).toBe("first");
	});

	it("returns an empty string when there is no assistant message", () => {
		const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
		expect(buildStopStdin(COMMON, messages).last_assistant_message).toBe("");
	});
});
