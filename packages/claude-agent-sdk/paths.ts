// Pure path resolution — no pi-coding-agent SDK import. Callers (index.ts) resolve
// `agentDir` / `configDirName` via `getAgentDir()` / `CONFIG_DIR_NAME` and pass them
// in, so this module never registers the SDK's module-load side effects (signal
// handlers, libuv handles) and stays cheap to import from tests.

import { join } from "node:path";

/** The provider's directory under `extensions/`, which holds its config.json. */
const CONFIG_PACKAGE_DIR_NAME = "claude-agent-sdk";

/** `<agentDir>/extensions/claude-agent-sdk/config.json` — the global config layer. */
export function globalConfigPath(agentDir: string): string {
	return join(agentDir, "extensions", CONFIG_PACKAGE_DIR_NAME, "config.json");
}

/** `<cwd>/<configDirName>/extensions/claude-agent-sdk/config.json` — the workspace config layer. */
export function projectConfigPath(cwd: string, configDirName: string): string {
	return join(cwd, configDirName, "extensions", CONFIG_PACKAGE_DIR_NAME, "config.json");
}

export function modelsCacheDir(agentDir: string): string {
	return agentDir;
}

export function modelsCachePath(agentDir: string): string {
	return join(modelsCacheDir(agentDir), "claude-agent-sdk-models.json");
}

export function modelSpecsCachePath(agentDir: string): string {
	return join(modelsCacheDir(agentDir), "claude-agent-sdk-model-specs.json");
}
