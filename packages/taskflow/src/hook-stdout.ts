/**
 * hook-stdout: classify a hook-runner HookOutput into the discriminated
 * union handlers.ts (S3) acts on (§3 "hook-stdout.ts の判別").
 *
 * Field names below are verified against the vendored hooks' own emitted
 * JSON (vendor/taskflow/hooks/{notes_index_reminder,notes_scan_gate,
 * session_progress_capture,session_init}.py), not CC's generic public
 * schema — the two differ (e.g. no top-level `hookEventName` check here).
 */

import type { HookOutput } from "./hook-runner.js";

/** The vocabulary events.ts's `accepts` column is drawn from. */
export type Kind = "context" | "deny" | "block" | "text" | "none";

export type HookOutcome =
	| { kind: "context"; text: string }
	| { kind: "deny"; reason: string }
	| { kind: "block"; reason: string }
	| { kind: "text"; text: string }
	| { kind: "none" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/**
 * §3's discrimination order: additionalContext, then permissionDecision
 * "deny", then top-level "block". Anything else — including a valid but
 * unrecognized JSON shape, a case §3 does not enumerate — falls to `none`,
 * the same bucket as `{}` / empty stdout.
 */
export function classifyHookOutput(output: HookOutput): HookOutcome {
	if (output.kind === "none") {
		return { kind: "none" };
	}
	if (output.kind === "text") {
		return { kind: "text", text: output.text };
	}

	const value = output.value;
	if (!isRecord(value)) {
		return { kind: "none" };
	}

	const hookSpecificOutput = isRecord(value.hookSpecificOutput) ? value.hookSpecificOutput : undefined;
	if (hookSpecificOutput && typeof hookSpecificOutput.additionalContext === "string") {
		return { kind: "context", text: hookSpecificOutput.additionalContext };
	}
	if (hookSpecificOutput && hookSpecificOutput.permissionDecision === "deny") {
		return { kind: "deny", reason: asString(hookSpecificOutput.permissionDecisionReason) };
	}
	if (value.decision === "block") {
		return { kind: "block", reason: asString(value.reason) };
	}

	return { kind: "none" };
}
