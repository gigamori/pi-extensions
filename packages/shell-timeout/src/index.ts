/**
 * Standalone pi CLI entry of shell-timeout: give the bash and PowerShell tools a timeout
 * (default and upper bound `seconds`, 600 unless configured) when
 * `<agentDir>/extensions/shell-timeout/config.json` sets `enabled: true`.
 *
 * Hosts that always bound the commands of a session they create import
 * `createShellTimeoutExtension` and pass `{ enabled: true }` instead of loading this entry.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createShellTimeoutExtension } from "./shell-timeout.js";

export {
	createShellTimeoutExtension,
	DEFAULT_SHELL_TIMEOUT_SECONDS,
	isValidShellTimeoutSeconds,
	loadShellTimeoutConfig,
	MAX_SHELL_TIMEOUT_SECONDS,
	resolveShellTimeout,
	SHELL_TIMEOUT_TOOL_NAMES,
	type ShellTimeoutConfig,
	type ShellTimeoutOptions,
	shellTimeoutConfigPath,
} from "./shell-timeout.js";

export default function (pi: ExtensionAPI): void {
	createShellTimeoutExtension()(pi);
}
