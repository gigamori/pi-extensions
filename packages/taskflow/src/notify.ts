/**
 * notify: loud-once session warnings + hook-disable gate (D-4, D-9), modeled
 * on llm-wiki/src/exec-bridge.ts's createExecBridge (lines 270-326). A spawn
 * failure disables every further hook call this session and shows the user
 * exactly one warning; a timeout (§3, D-4) only warns, once per session, and
 * leaves hooks running.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TaskflowLogFn } from "./hook-runner.js";

const HOOK_ERROR_CUSTOM_TYPE = "taskflow-hook-error";
const HOOK_TIMEOUT_CUSTOM_TYPE = "taskflow-hook-timeout";

export interface HookGate {
	/** True once a hook failed to spawn this session; callers should skip running further hooks. */
	disabled(): boolean;
	/** Report a spawn failure: warns once (pi.sendMessage, falling back to log), then disables the gate. */
	reportFailure(message: string): void;
	/** D-4: report a timeout — warns once per session the same way, and leaves the gate enabled. */
	reportTimeout(message: string): void;
	/** D-9: clear the gate and the timeout warning at session_start so a new session gets its own warnings. */
	reset(): void;
}

export function createHookGate(pi: ExtensionAPI, log: TaskflowLogFn): HookGate {
	let disabled = false;
	let timeoutWarned = false;

	const warnUser = (customType: string, text: string): void => {
		try {
			pi.sendMessage({ customType, content: text, display: true }, {});
		} catch {
			log("error", text);
		}
	};

	return {
		disabled: () => disabled,
		reportFailure(message: string): void {
			if (disabled) {
				return;
			}
			disabled = true;
			warnUser(HOOK_ERROR_CUSTOM_TYPE, `[taskflow] ${message}. Hooks disabled for this session.`);
		},
		reportTimeout(message: string): void {
			if (timeoutWarned) {
				return;
			}
			timeoutWarned = true;
			warnUser(
				HOOK_TIMEOUT_CUSTOM_TYPE,
				`[taskflow] ${message}. Its output was ignored and hooks keep running; later timeouts this session are only logged.`,
			);
		},
		reset(): void {
			disabled = false;
			timeoutWarned = false;
		},
	};
}
