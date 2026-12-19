/**
 * options: TaskflowOptions (D-10) and default resolution for the fields
 * paths.ts does not own (vendorRoot/generatedDir are paths.ts's job, §2).
 *
 * `agentModel` and `childExtensionFactories` pass straight through:
 * index.ts hands them to the Agent tool (agent-tool.ts).
 */

import type { InlineExtensionInput } from "@gigamori/pi-child-session-core";
import type { TaskflowMode } from "./events.js";
import type { TaskflowLogFn, TaskflowLogLevel } from "./hook-runner.js";

export type { TaskflowMode } from "./events.js";

/**
 * A working directory the host prepared for read-only hooks. `cwd` is where the hook process runs and what its stdin
 * `cwd` says; `dispose` is called once, after every hook run that used the view has settled (a failing `dispose` is
 * logged and otherwise ignored).
 */
export interface TaskflowHookView {
	cwd: string;
	dispose: () => void | Promise<void>;
}

/**
 * `cwd` is the session's working directory. `includeProjectFiles` is true only for a UserPromptSubmit hook that reads
 * project files (the project index, rules and tasks); false for every other hook, which needs none.
 */
export type PrepareHookView = (
	cwd: string,
	includeProjectFiles: boolean,
) => TaskflowHookView | Promise<TaskflowHookView>;

export interface TaskflowOptions {
	vendorRoot?: string;
	generatedDir?: string;
	env?: Record<string, string>;
	agentModel?: (subagentType: string) => { provider: string; model: string } | undefined;
	onProjectResolved?: (project: string, sessionId: string) => void;
	mode?: TaskflowMode;
	childExtensionFactories?: InlineExtensionInput[];
	log?: TaskflowLogFn;
	/**
	 * Read-only host seam. When set, the adapter runs every hook inside the view this callback returns instead of the
	 * session's own working directory. It requires `TASKFLOW_READONLY=1` in the hook environment; without it, or when
	 * the callback throws or returns no usable view, no hook runs. Unset leaves the hooks' working directory unchanged.
	 */
	prepareHookView?: PrepareHookView;
	/**
	 * Called for each hook run: an integer from 1 to 2147483647 is the timeout in milliseconds of every hook; undefined
	 * or any other value leaves each hook its default (see {@link resolveTimeoutMs}). Unset: the defaults.
	 */
	hookTimeoutMs?: () => number | undefined;
	/**
	 * Called for each Agent tool call: an integer of at least 1 is the call's deadline in milliseconds, cut to
	 * MAX_AGENT_TOOL_TIMEOUT_MS; undefined or any other value leaves the default (see
	 * {@link resolveAgentToolTimeoutMs}). Unset: the default.
	 */
	agentToolTimeoutMs?: () => number | undefined;
}

export interface ResolvedOptions {
	env: Record<string, string> | undefined;
	agentModel: TaskflowOptions["agentModel"];
	onProjectResolved: TaskflowOptions["onProjectResolved"];
	mode: TaskflowMode;
	childExtensionFactories: InlineExtensionInput[] | undefined;
	log: TaskflowLogFn;
	prepareHookView: PrepareHookView | undefined;
	hookTimeoutMs: TaskflowOptions["hookTimeoutMs"];
	agentToolTimeoutMs: TaskflowOptions["agentToolTimeoutMs"];
}

/** D-10: "未指定時は console.warn / console.error" — "info" has no default sink and is dropped. */
function defaultLog(level: TaskflowLogLevel, message: string): void {
	if (level === "warn") {
		console.warn(`[taskflow] ${message}`);
		return;
	}
	if (level === "error") {
		console.error(`[taskflow] ${message}`);
	}
}

/** D-9: default mode is "full"; D-10: "未指定時は console.warn / console.error" for log. */
export function resolveOptions(options: TaskflowOptions = {}): ResolvedOptions {
	return {
		env: options.env,
		agentModel: options.agentModel,
		onProjectResolved: options.onProjectResolved,
		mode: options.mode ?? "full",
		childExtensionFactories: options.childExtensionFactories,
		log: options.log ?? defaultLog,
		prepareHookView: options.prepareHookView,
		hookTimeoutMs: options.hookTimeoutMs,
		agentToolTimeoutMs: options.agentToolTimeoutMs,
	};
}

/** D-4 defaults; UserPromptSubmit gets the shorter CC-documented timeout. */
export const DEFAULT_HOOK_TIMEOUT_MS = 600_000;
export const USER_PROMPT_SUBMIT_TIMEOUT_MS = 30_000;
/** D-4: Node's `setTimeout` treats any larger delay as 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * D-4: an override (the `hookTimeoutMs` option's value) that is an integer from 1 to MAX_TIMEOUT_MS applies
 * uniformly to every hook; anything else falls back to the per-event-type default. No environment variable is read.
 */
export function resolveTimeoutMs(isUserPromptSubmit: boolean, override: number | undefined): number {
	if (override !== undefined && Number.isInteger(override) && override >= 1 && override <= MAX_TIMEOUT_MS) {
		return override;
	}
	return isUserPromptSubmit ? USER_PROMPT_SUBMIT_TIMEOUT_MS : DEFAULT_HOOK_TIMEOUT_MS;
}

/** nonblocking-subagent D13: the Agent tool's deadline for the whole call, over every model candidate tried in turn; default and upper bound. */
export const DEFAULT_AGENT_TOOL_TIMEOUT_MS = 600_000;
export const MAX_AGENT_TOOL_TIMEOUT_MS = 600_000;

/**
 * nonblocking-subagent D13: same shape as {@link resolveTimeoutMs} (an override, the `agentToolTimeoutMs` option's
 * value, that is an integer of at least 1 replaces the default, anything else falls back to it), except that a value
 * above MAX_AGENT_TOOL_TIMEOUT_MS is cut to it. No environment variable is read.
 */
export function resolveAgentToolTimeoutMs(override: number | undefined): number {
	if (override !== undefined && Number.isInteger(override) && override >= 1) {
		return Math.min(override, MAX_AGENT_TOOL_TIMEOUT_MS);
	}
	return DEFAULT_AGENT_TOOL_TIMEOUT_MS;
}
