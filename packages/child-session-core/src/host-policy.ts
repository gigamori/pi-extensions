/**
 * Process-wide host policy for in-process child sessions.
 *
 * A host that runs in a process of its own and cannot trust the people who use it (pi-studio's shared
 * web host) sets this once at startup, before any child starts. Every child builder reads it through the
 * core: subagent, skill-fork, the taskflow `Agent` tool and btw all clamp their tools with
 * `applyToolClamp` and build their services with `getChildServices`, so none of them is configured one
 * by one. Nothing is set by default, and an unset policy changes nothing.
 *
 * The policy lives on `globalThis` under a `Symbol.for` key so that every copy of this module in the
 * process (a host bundle and a workspace package can each carry one) reads the one the host set.
 */

import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";

export interface ChildSettingsContext {
	cwd: string;
	agentDir: string;
	/** The parent's project-trust decision; undefined when the caller does not know it. */
	projectTrusted?: boolean;
}

export interface ChildHostPolicy {
	/**
	 * Tool names no child may have active, applied by `applyToolClamp` after the child's own allowlist,
	 * denylist, `alwaysAllow` and inherit-all (a shared host passes `["powershell"]`). A name the child
	 * does not have is ignored without a warning.
	 */
	excludedTools?: readonly string[];
	/**
	 * Builds the SettingsManager of every child services bundle (and of the CLI extension catalog read),
	 * in place of the file-backed `SettingsManager.create(cwd, agentDir)`. A host that must not change its
	 * owner's settings files returns a copy-on-write manager, so a child launch cannot write them.
	 */
	createSettingsManager?: (context: ChildSettingsContext) => SettingsManager;
}

const CHILD_HOST_POLICY_KEY = Symbol.for("@gigamori/pi-child-session-core:host-policy");

/**
 * Set the policy for every child started after this call, replacing the previous one; `undefined` clears
 * it. Children that already run keep the tools and settings they were built with.
 */
export function setChildHostPolicy(policy: ChildHostPolicy | undefined): void {
	const host = globalThis as { [CHILD_HOST_POLICY_KEY]?: ChildHostPolicy };
	if (policy === undefined) {
		delete host[CHILD_HOST_POLICY_KEY];
		return;
	}
	host[CHILD_HOST_POLICY_KEY] = {
		...(policy.excludedTools === undefined ? {} : { excludedTools: [...policy.excludedTools] }),
		...(policy.createSettingsManager === undefined ? {} : { createSettingsManager: policy.createSettingsManager }),
	};
}

/** The policy the host set, or undefined when it set none. */
export function getChildHostPolicy(): ChildHostPolicy | undefined {
	return (globalThis as { [CHILD_HOST_POLICY_KEY]?: ChildHostPolicy })[CHILD_HOST_POLICY_KEY];
}

/**
 * Options for `createAgentSessionFromServices` that apply the policy's excluded tools at construction: spread
 * into the call. Pi then never registers those tools in the child (`getAllTools()` does not list them, and no
 * `setActiveToolsByName` can bring them back). Empty when the policy excludes nothing, so a host without a
 * policy builds the same call as before.
 */
export function childSessionConstructionOptions(): { excludeTools?: string[] } {
	const excluded = getChildHostPolicy()?.excludedTools;
	return excluded && excluded.length > 0 ? { excludeTools: [...excluded] } : {};
}

/** The host policy's SettingsManager when it supplies one, else the file-backed default. */
export function createChildSettingsManager(
	cwd: string,
	agentDir: string = getAgentDir(),
	options: { projectTrusted?: boolean } = {},
): SettingsManager {
	const factory = getChildHostPolicy()?.createSettingsManager;
	if (factory) {
		return factory({
			cwd,
			agentDir,
			...(options.projectTrusted === undefined ? {} : { projectTrusted: options.projectTrusted }),
		});
	}
	return SettingsManager.create(cwd, agentDir, options);
}
