/**
 * Pi extension: context:fork skill support.
 * Runs skills with `context: fork` frontmatter in isolated subagent sessions.
 */

import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createSwitchableChildRunManager, resolveChildSessionConfig } from "@gigamori/pi-child-session-core";
import { createSkillForkExtension } from "./skill-fork.js";

// Re-exports for programmatic use
export { createSkillForkExtension } from "./skill-fork.js";
export { expandShellInjections, expandSkillContent, parseArguments, substituteVariables } from "./skill-fork-expand.js";
export { type ForkableSkillEntry, ForkableSkillRegistry } from "./skill-fork-registry.js";

export default function (pi: ExtensionAPI): void {
	// The child-session config the subagent tool reads too; profiles, stop grace and the delegation deadline apply
	// here. Provisional values from the global layer until session_start reads both layers with the session's cwd and
	// trust; session_start reads the global layer again and reports its problems, so it is not warned about here.
	let config = resolveChildSessionConfig({ agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME }, () => {});
	// session_start may change the limits; forks started before keep theirs.
	const childRuns = createSwitchableChildRunManager({
		timeoutSeconds: config.timeoutSeconds,
		stopGraceSeconds: config.stopGraceSeconds,
	});
	pi.on("session_start", (_event, ctx) => {
		config = resolveChildSessionConfig(
			{
				agentDir: getAgentDir(),
				configDirName: CONFIG_DIR_NAME,
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
			},
			(message) => console.warn(`[skill-fork] ${message}`),
		);
		childRuns.reconfigure({ timeoutSeconds: config.timeoutSeconds, stopGraceSeconds: config.stopGraceSeconds });
	});
	createSkillForkExtension({ executionProfilesProvider: () => config.executionProfiles, childRuns })(pi);
}
