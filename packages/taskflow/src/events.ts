/**
 * events: the Pi event → CC hook mapping table (§5), in hooks.json order —
 * every row except row 9, which Pi does not run (see the note in its place
 * below) — including `apply` (§5's "結果変換" column, filled in by S3 and
 * completed here by S5 for row 8). One row is the adapter's own:
 * `child_context.py`, which hooks.json does not register, runs on a
 * child-ledger instance's `before_agent_start` (see the note in its place).
 * Each entry's `apply` is a pure function of the classified hook outcome —
 * it never touches `pi`, `ctx`, or the original Pi event, so it stays a
 * plain data table; handlers.ts (which does hold `ctx`/`pi`) executes the
 * returned `ApplyEffect` (appending to a tool_result's own `content`,
 * calling `pi.sendMessage`, calling the SDK's `compact()`, etc).
 *
 * Row 8 (`precompact_flush.py`) is D-7: its 結果変換 cell in §5 reads "D-7",
 * which resolves `ctx.model` / `ctx.modelRegistry.getApiKeyAndHeaders` and
 * calls the SDK's `compact()` — all `ctx`-dependent steps `apply` itself must
 * not do (kept in handlers.ts's `session_before_compact` registration
 * instead). This row's `apply` only performs the part D-7 assigns to the
 * hook's own output: a non-empty "text" outcome (the flush's pending-task
 * line) becomes the `customInstructions` handlers.ts passes into `compact()`;
 * `none` (the common, silent case) carries nothing to convert.
 */

import type { HookOutcome, Kind } from "./hook-stdout.js";

export type TaskflowMode = "full" | "child-ledger";

export type PiTaskflowEvent =
	| "tool_call"
	| "tool_result"
	| "session_compact"
	| "before_agent_start"
	| "session_before_compact"
	| "agent_end";

export type CcHookEventName =
	| "PreToolUse"
	| "PostToolUse"
	| "SessionStart"
	| "UserPromptSubmit"
	| "PreCompact"
	| "Stop";

/**
 * §5's "結果変換" column, as a closed set of effects handlers.ts knows how
 * to execute. `display`/`deliverAs`/`triggerTurn` mirror the literal
 * `pi.sendMessage` arguments each row's design text spells out (§5 rows 1
 * and 10) — kept on the effect itself so `apply` stays pure and handlers.ts
 * does not have to re-derive them per row.
 */
export type ApplyEffect =
	| { kind: "none" }
	| { kind: "block"; reason: string }
	| { kind: "appendText"; text: string }
	| { kind: "beforeAgentStartContext"; text: string }
	| { kind: "compaction"; customInstructions: string }
	| {
			kind: "sendMessage";
			customType: string;
			content: string;
			display: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
			triggerTurn?: boolean;
	  };

export interface EventTableEntry {
	piEvent: PiTaskflowEvent;
	ccEvent: CcHookEventName;
	match: (toolName: string | undefined) => boolean;
	scripts: readonly string[];
	accepts: readonly Kind[];
	/** §5's 結果変換, as a pure function of the already-classified outcome (see this file's header comment for row 8's split with handlers.ts). */
	apply: (outcome: HookOutcome) => ApplyEffect;
	modes: readonly TaskflowMode[];
}

const always = (): boolean => true;
const isWriteOrEdit = (toolName: string | undefined): boolean => toolName === "write" || toolName === "edit";
const isGrep = (toolName: string | undefined): boolean => toolName === "grep";
const isWriteEditOrBash = (toolName: string | undefined): boolean =>
	toolName === "write" || toolName === "edit" || toolName === "bash";
const isRead = (toolName: string | undefined): boolean => toolName === "read";

const FULL: readonly TaskflowMode[] = ["full"];
const CHILD_LEDGER: readonly TaskflowMode[] = ["child-ledger"];
const FULL_AND_CHILD_LEDGER: readonly TaskflowMode[] = ["full", "child-ledger"];

const NONE_EFFECT: ApplyEffect = { kind: "none" };

/** Row 1: notes_index_reminder.py — sendMessage steer, not a tool_call return value (no context field on ToolCallEventResult). */
const applyNotesIndexReminder = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "context"
		? {
				kind: "sendMessage",
				customType: "taskflow-reminder",
				content: outcome.text,
				display: false,
				deliverAs: "steer",
			}
		: NONE_EFFECT;

/** Row 2: notes_scan_gate.py — deny becomes a ToolCallEventResult block. */
const applyNotesScanGate = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "deny" ? { kind: "block", reason: outcome.reason } : NONE_EFFECT;

/** Row 4: task_rebuild_progress.py — context text appended to the tool_result's own content array. */
const applyTaskRebuildProgress = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "context" ? { kind: "appendText", text: outcome.text } : NONE_EFFECT;

/** Row 7: session_init.py, and the child-ledger child_context.py row — context becomes a before_agent_start customType message. */
const applySessionInit = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "context" ? { kind: "beforeAgentStartContext", text: outcome.text } : NONE_EFFECT;

/** Row 10: session_progress_capture.py — block becomes a followUp sendMessage that continues the turn (D-16 round count is handlers.ts's job). */
const applySessionProgressCapture = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "block"
		? {
				kind: "sendMessage",
				customType: "taskflow-stop-block",
				content: outcome.reason,
				display: true,
				deliverAs: "followUp",
				triggerTurn: true,
			}
		: NONE_EFFECT;

/** Rows 3, 5, 6: accepts "none" — nothing to convert regardless of outcome. */
const applyNone = (): ApplyEffect => NONE_EFFECT;

/** Row 8: precompact_flush.py — D-7. A non-empty "text" outcome (the flush's pending-task line) becomes compact()'s customInstructions; "none" (the common, silent case) converts to nothing, leaving compaction to the default path. */
const applyPrecompactFlush = (outcome: HookOutcome): ApplyEffect =>
	outcome.kind === "text" ? { kind: "compaction", customInstructions: outcome.text } : NONE_EFFECT;

/**
 * D-13: child-ledger runs only the tool_call grep deny row (#2), the
 * tool_result write/edit/bash/read rows (#5, #6 below) and the adapter's own
 * child_context.py row. #2 is there for CC parity — CC runs plugin PreToolUse
 * hooks on a subagent's calls too — and #1 (notes_index_reminder.py) stays
 * full-only: the user chose to carry over the deny row alone.
 */
export const EVENTS: readonly EventTableEntry[] = [
	{
		piEvent: "tool_call",
		ccEvent: "PreToolUse",
		match: isWriteOrEdit,
		scripts: ["hooks/notes_index_reminder.py"],
		accepts: ["context"],
		apply: applyNotesIndexReminder,
		modes: FULL,
	},
	{
		piEvent: "tool_call",
		ccEvent: "PreToolUse",
		match: isGrep,
		scripts: ["hooks/notes_scan_gate.py"],
		accepts: ["deny"],
		apply: applyNotesScanGate,
		modes: FULL_AND_CHILD_LEDGER,
	},
	{
		piEvent: "session_compact",
		ccEvent: "SessionStart",
		match: always,
		scripts: ["hooks/session_compact_reset.py"],
		accepts: ["none"],
		apply: applyNone,
		modes: FULL,
	},
	{
		piEvent: "tool_result",
		ccEvent: "PostToolUse",
		match: isWriteEditOrBash,
		scripts: ["hooks/task_rebuild_progress.py"],
		accepts: ["context"],
		apply: applyTaskRebuildProgress,
		modes: FULL,
	},
	{
		piEvent: "tool_result",
		ccEvent: "PostToolUse",
		match: isWriteEditOrBash,
		scripts: ["hooks/touched_capture.py"],
		accepts: ["none"],
		apply: applyNone,
		modes: FULL_AND_CHILD_LEDGER,
	},
	{
		piEvent: "tool_result",
		ccEvent: "PostToolUse",
		match: isRead,
		scripts: ["hooks/read_capture.py"],
		accepts: ["none"],
		apply: applyNone,
		modes: FULL_AND_CHILD_LEDGER,
	},
	{
		piEvent: "before_agent_start",
		ccEvent: "UserPromptSubmit",
		match: always,
		scripts: ["hooks/session_init.py"],
		accepts: ["context"],
		apply: applySessionInit,
		modes: FULL,
	},
	// Not in hooks.json: no Claude Code event reaches child_context.py. A child-ledger instance runs it on each
	// user run of a child that was not started by the Agent tool, so a `pj:<project>` within the first 500
	// characters of the child's prompt brings that project's index and rules. It reads and writes no state.
	{
		piEvent: "before_agent_start",
		ccEvent: "UserPromptSubmit",
		match: always,
		scripts: ["hooks/child_context.py"],
		accepts: ["context"],
		apply: applySessionInit,
		modes: CHILD_LEDGER,
	},
	{
		piEvent: "session_before_compact",
		ccEvent: "PreCompact",
		match: always,
		scripts: ["hooks/precompact_flush.py"],
		accepts: ["text"],
		apply: applyPrecompactFlush,
		modes: FULL,
	},
	// Row 9 (`hooks/session_sync.py`) is left out on purpose: it copies CC's own plans and
	// auto-memory (under `~/.claude`, or CLAUDE_CONFIG_DIR) into the project. Pi has no
	// counterpart, and on a machine with `~/.claude` it would copy CC's files into a Pi
	// session's project.
	{
		piEvent: "agent_end",
		ccEvent: "Stop",
		match: always,
		scripts: ["hooks/session_progress_capture.py"],
		accepts: ["block"],
		apply: applySessionProgressCapture,
		modes: FULL,
	},
];
