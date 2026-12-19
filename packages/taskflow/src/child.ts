/**
 * child: the child-ledger entry (D-13) for a host that loads a child's
 * extensions by path from the parent's settings `packages` — the CLI child
 * catalog of child-session-core hands a child this file in place of
 * `dist/index.js`. pi's loader calls a default export once with the api.
 *
 * It reads `hookTimeoutMs` from the same config.json layers as the default
 * entry, and nothing else: the parent's default entry has already written the
 * shared variables to `process.env`, and this entry writes none.
 */

import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveTaskflowConfig } from "./config.js";
import { createTaskflowExtension } from "./index.js";

export default function (pi: ExtensionAPI): void {
	// The parent's default entry reads the same files and reports their problems; a child would repeat them each run.
	const ignoreWarning = (): void => {};
	let hookTimeoutMs = resolveTaskflowConfig(
		{ agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME },
		ignoreWarning,
	).hookTimeoutMs;
	pi.on("session_start", (_event, ctx) => {
		hookTimeoutMs = resolveTaskflowConfig(
			{
				agentDir: getAgentDir(),
				configDirName: CONFIG_DIR_NAME,
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
			},
			ignoreWarning,
		).hookTimeoutMs;
	});
	createTaskflowExtension({ mode: "child-ledger", hookTimeoutMs: () => hookTimeoutMs })(pi);
}
