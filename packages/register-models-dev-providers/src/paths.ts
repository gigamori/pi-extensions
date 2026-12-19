/** Where the extension keeps its files under pi's agent directory. */

import { join } from "node:path";

/** `<agentDir>/extensions/register-models-dev-providers`. */
export function extensionDir(agentDir: string): string {
	return join(agentDir, "extensions", "register-models-dev-providers");
}

/** The user's configuration. */
export function configPath(agentDir: string): string {
	return join(extensionDir(agentDir), "config.json");
}

/** The cached models.dev entries of the allowlisted providers. */
export function cachePath(agentDir: string): string {
	return join(extensionDir(agentDir), "cache.json");
}

/** The pinned destinations and key variables. */
export function pinsPath(agentDir: string): string {
	return join(extensionDir(agentDir), "pins.json");
}
