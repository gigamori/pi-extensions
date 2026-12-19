import { describe, expect, it } from "vitest";
import { EVENTS } from "../src/events.js";

describe("EVENTS", () => {
	it("has exactly ten entries", () => {
		expect(EVENTS).toHaveLength(10);
	});

	it("does not run the CC plan and memory sync hook", () => {
		expect(EVENTS.flatMap((entry) => entry.scripts)).not.toContain("hooks/session_sync.py");
	});

	it("keeps the vendored hook registration order, with the adapter's own child_context row after session_init", () => {
		expect(EVENTS.map((entry) => entry.scripts[0])).toEqual([
			"hooks/notes_index_reminder.py",
			"hooks/notes_scan_gate.py",
			"hooks/session_compact_reset.py",
			"hooks/task_rebuild_progress.py",
			"hooks/touched_capture.py",
			"hooks/read_capture.py",
			"hooks/session_init.py",
			"hooks/child_context.py",
			"hooks/precompact_flush.py",
			"hooks/session_progress_capture.py",
		]);
	});

	it("pairs each entry with its Pi event and CC hook name", () => {
		expect(EVENTS.map((entry) => [entry.piEvent, entry.ccEvent])).toEqual([
			["tool_call", "PreToolUse"],
			["tool_call", "PreToolUse"],
			["session_compact", "SessionStart"],
			["tool_result", "PostToolUse"],
			["tool_result", "PostToolUse"],
			["tool_result", "PostToolUse"],
			["before_agent_start", "UserPromptSubmit"],
			["before_agent_start", "UserPromptSubmit"],
			["session_before_compact", "PreCompact"],
			["agent_end", "Stop"],
		]);
	});

	it("fixes the accepted output kind per entry", () => {
		expect(EVENTS.map((entry) => [...entry.accepts])).toEqual([
			["context"],
			["deny"],
			["none"],
			["context"],
			["none"],
			["none"],
			["context"],
			["context"],
			["text"],
			["block"],
		]);
	});

	it("registers only the grep deny tool_call row, the write/edit/bash/read tool_result rows and the child_context row for the child-ledger mode", () => {
		expect(EVENTS.map((entry) => [...entry.modes])).toEqual([
			["full"],
			["full", "child-ledger"],
			["full"],
			["full"],
			["full", "child-ledger"],
			["full", "child-ledger"],
			["full"],
			["child-ledger"],
			["full"],
			["full"],
		]);
	});

	it("matches write and edit for the notes index reminder row", () => {
		const entry = EVENTS[0];
		expect(entry.match("write")).toBe(true);
		expect(entry.match("edit")).toBe(true);
		expect(entry.match("bash")).toBe(false);
	});

	it("matches only grep for the notes scan gate row", () => {
		const entry = EVENTS[1];
		expect(entry.match("grep")).toBe(true);
		expect(entry.match("write")).toBe(false);
	});

	it("matches write, edit, and bash for the progress rebuild and touched capture rows", () => {
		for (const entry of [EVENTS[3], EVENTS[4]]) {
			expect(entry.match("write")).toBe(true);
			expect(entry.match("edit")).toBe(true);
			expect(entry.match("bash")).toBe(true);
			expect(entry.match("read")).toBe(false);
		}
	});

	it("matches only read for the read capture row", () => {
		expect(EVENTS[5].match("read")).toBe(true);
		expect(EVENTS[5].match("write")).toBe(false);
	});

	it("always matches the always-on rows regardless of tool name", () => {
		for (const index of [2, 6, 7, 8, 9]) {
			expect(EVENTS[index].match(undefined)).toBe(true);
			expect(EVENTS[index].match("write")).toBe(true);
		}
	});

	it("defines apply for every row, including the PreCompact row", () => {
		expect(EVENTS.every((entry) => typeof entry.apply === "function")).toBe(true);
	});

	it("sends a steer message for the notes index reminder row's context outcome", () => {
		const effect = EVENTS[0].apply?.({ kind: "context", text: "rules text" });
		expect(effect).toEqual({
			kind: "sendMessage",
			customType: "taskflow-reminder",
			content: "rules text",
			display: false,
			deliverAs: "steer",
		});
	});

	it("ignores a non-context outcome for the notes index reminder row", () => {
		expect(EVENTS[0].apply?.({ kind: "none" })).toEqual({ kind: "none" });
	});

	it("blocks with the reason for the notes scan gate row's deny outcome", () => {
		expect(EVENTS[1].apply?.({ kind: "deny", reason: "corpus scan" })).toEqual({
			kind: "block",
			reason: "corpus scan",
		});
	});

	it("appends the hook's text for the task rebuild progress row's context outcome", () => {
		expect(EVENTS[3].apply?.({ kind: "context", text: "[auto-rebuild] did a thing" })).toEqual({
			kind: "appendText",
			text: "[auto-rebuild] did a thing",
		});
	});

	it("returns none for the rows whose accepted kind carries no data", () => {
		for (const index of [2, 4, 5]) {
			expect(EVENTS[index].apply?.({ kind: "none" })).toEqual({ kind: "none" });
		}
	});

	it("builds a before_agent_start context effect for the session_init row's context outcome", () => {
		expect(EVENTS[6].apply?.({ kind: "context", text: "[Progress Session]" })).toEqual({
			kind: "beforeAgentStartContext",
			text: "[Progress Session]",
		});
	});

	it("builds a before_agent_start context effect for the child_context row's context outcome", () => {
		expect(EVENTS[7].apply?.({ kind: "context", text: "[Project Context: demo]" })).toEqual({
			kind: "beforeAgentStartContext",
			text: "[Project Context: demo]",
		});
	});

	it("turns the precompact flush row's text outcome into a compaction effect", () => {
		expect(EVENTS[8].apply?.({ kind: "text", text: "Preserve verbatim in the summary: … for: p/t" })).toEqual({
			kind: "compaction",
			customInstructions: "Preserve verbatim in the summary: … for: p/t",
		});
	});

	it("ignores a none outcome for the precompact flush row (the common, silent case)", () => {
		expect(EVENTS[8].apply?.({ kind: "none" })).toEqual({ kind: "none" });
	});

	it("builds a followUp stop-block sendMessage for the session progress capture row's block outcome", () => {
		expect(EVENTS[9].apply?.({ kind: "block", reason: "unflushed work" })).toEqual({
			kind: "sendMessage",
			customType: "taskflow-stop-block",
			content: "unflushed work",
			display: true,
			deliverAs: "followUp",
			triggerTurn: true,
		});
	});
});
