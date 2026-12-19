/**
 * The user's configuration: the allowlist of models.dev providers and, for each, the
 * settings that override what is pinned. Only the user layer is read; a workspace file is
 * never used (see `workspaceConfigPath`, which the extension uses to warn about one).
 */

import { join } from "node:path";
import type { UpstreamSettings } from "./convert.js";
import { readJsonFile } from "./json-file.js";
import { PROTOCOLS, type Protocol } from "./models-dev.js";
import { configPath } from "./paths.js";

export interface RegisterModelsDevConfig {
	/** Settings by models.dev provider id. */
	providers: Record<string, UpstreamSettings>;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const UPSTREAM_KEYS: readonly string[] = ["protocols", "apiKeyEnv", "origins", "includeDeprecated"];

/** The configuration under `agentDir`; a missing file is an empty configuration. */
export function readRegisterModelsDevConfig(
	agentDir: string,
	warn: (message: string) => void,
): RegisterModelsDevConfig {
	const read = readJsonFile(configPath(agentDir));
	if (read.kind === "missing") return { providers: {} };
	if (read.kind === "invalid") {
		warn(`the config file is unreadable and nothing is registered (${read.reason}).`);
		return { providers: {} };
	}
	return parseRegisterModelsDevConfig(read.value, warn);
}

/** Validates a parsed config; an upstream with an invalid setting is left out with a warning. */
export function parseRegisterModelsDevConfig(value: unknown, warn: (message: string) => void): RegisterModelsDevConfig {
	if (!isRecord(value)) {
		warn("the config file is not a JSON object and nothing is registered.");
		return { providers: {} };
	}
	for (const key of Object.keys(value)) {
		if (key !== "providers") warn(`the config file has an unknown key "${key}"; it is ignored.`);
	}
	const entries = value.providers ?? {};
	if (!isRecord(entries)) {
		warn('"providers" in the config file is not an object and nothing is registered.');
		return { providers: {} };
	}
	const providers: Record<string, UpstreamSettings> = {};
	for (const [id, raw] of Object.entries(entries)) {
		const parsed = parseUpstream(raw);
		if (typeof parsed === "string") warn(`providers.${id}: ${parsed}; it is not registered.`);
		else providers[id] = parsed;
	}
	return { providers };
}

/** Where the workspace's file would be; it is never read, only reported. */
export function workspaceConfigPath(cwd: string, configDirName: string): string {
	return join(cwd, configDirName, "extensions", "register-models-dev-providers", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The settings of one upstream, or the reason they are invalid. */
function parseUpstream(raw: unknown): UpstreamSettings | string {
	if (!isRecord(raw)) return "the value is not an object";
	const unknown = Object.keys(raw).find((key) => !UPSTREAM_KEYS.includes(key));
	if (unknown !== undefined) return `unknown key "${unknown}"`;
	const settings: UpstreamSettings = {};
	if (raw.protocols !== undefined) {
		const protocols = raw.protocols;
		const valid =
			Array.isArray(protocols) &&
			protocols.length > 0 &&
			new Set(protocols).size === protocols.length &&
			protocols.every((protocol) => PROTOCOLS.includes(protocol));
		if (!valid) return `"protocols" must list one or more of ${PROTOCOLS.join(", ")} without repeats`;
		settings.protocols = protocols as Protocol[];
	}
	if (raw.apiKeyEnv !== undefined) {
		if (typeof raw.apiKeyEnv !== "string" || !ENV_NAME.test(raw.apiKeyEnv)) {
			return '"apiKeyEnv" must be an environment variable name';
		}
		settings.apiKeyEnv = raw.apiKeyEnv;
	}
	if (raw.origins !== undefined) {
		const origins = raw.origins;
		if (!Array.isArray(origins) || origins.length === 0 || !origins.every(isOrigin)) {
			return '"origins" must list one or more origins such as https://api.example.com (scheme, host and port only)';
		}
		settings.origins = origins as string[];
	}
	if (raw.includeDeprecated !== undefined) {
		if (typeof raw.includeDeprecated !== "boolean") return '"includeDeprecated" must be true or false';
		settings.includeDeprecated = raw.includeDeprecated;
	}
	return settings;
}

function isOrigin(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		return new URL(value).origin === value;
	} catch {
		return false;
	}
}
