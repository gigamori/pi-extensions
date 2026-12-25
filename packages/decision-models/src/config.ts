/**
 * The decision-models configuration: which decision servers to register and which model
 * each use is bound to.
 *
 * The pi CLI reads it from two files of the same shape, the user file under the agent
 * directory and, only in a trusted workspace, the workspace file; the workspace file
 * wins. A host with its own settings store (pi-studio) builds the same object from its
 * settings and passes it in, so no file is read there.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/** One decision server, registered as one classifier provider whose id is `name`. */
export interface DecisionServerConfig {
	/** Provider id in the model registry. */
	name: string;
	/** Base URL of the server, without `/v1`. */
	url: string;
	/** Model ids to register. A server with none is not registered. */
	models: string[];
}

/** The model a use is bound to. */
export interface DecisionRoleBinding {
	provider: string;
	model: string;
}

export interface DecisionModelsConfig {
	servers: DecisionServerConfig[];
	/** Use id → bound model. */
	roles: Record<string, DecisionRoleBinding>;
}

export const EMPTY_DECISION_MODELS_CONFIG: DecisionModelsConfig = Object.freeze({
	servers: [],
	roles: {},
}) as DecisionModelsConfig;

const PACKAGE_DIR = "decision-models";

/** `<agentDir>/extensions/decision-models/config.json`. */
export function userDecisionModelsConfigPath(agentDir: string): string {
	return path.join(agentDir, "extensions", PACKAGE_DIR, "config.json");
}

/** `<cwd>/<configDirName>/extensions/decision-models/config.json`. */
export function workspaceDecisionModelsConfigPath(cwd: string, configDirName: string): string {
	return path.join(cwd, configDirName, "extensions", PACKAGE_DIR, "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

function parseServer(value: unknown, where: string, warn: (message: string) => void): DecisionServerConfig | undefined {
	if (!isRecord(value)) {
		warn(`${where}: a server must be an object; ignored.`);
		return undefined;
	}
	if (!isNonEmptyString(value.name)) {
		warn(`${where}: "name" must be a non-empty string; server ignored.`);
		return undefined;
	}
	const name = value.name.trim();
	if (!isNonEmptyString(value.url) || !isHttpUrl(value.url.trim())) {
		warn(`${where}: server "${name}" needs an http or https "url"; ignored.`);
		return undefined;
	}
	let models: string[] = [];
	if (value.models !== undefined) {
		if (!Array.isArray(value.models) || !value.models.every(isNonEmptyString)) {
			warn(`${where}: "models" of server "${name}" must be a list of model ids; server ignored.`);
			return undefined;
		}
		models = [...new Set(value.models.map((model) => model.trim()))];
	}
	return { name, url: value.url.trim().replace(/\/+$/u, ""), models };
}

function parseBinding(
	roleId: string,
	value: unknown,
	where: string,
	warn: (message: string) => void,
): DecisionRoleBinding | undefined {
	if (!isRecord(value) || !isNonEmptyString(value.provider) || !isNonEmptyString(value.model)) {
		warn(`${where}: use "${roleId}" needs a "provider" and a "model"; ignored.`);
		return undefined;
	}
	return { provider: value.provider.trim(), model: value.model.trim() };
}

/**
 * Checks a configuration value (a parsed config.json or a host's settings). Invalid
 * entries are dropped with a warning; the rest is kept. `where` names the source in
 * the warnings.
 */
export function parseDecisionModelsConfig(
	value: unknown,
	where: string,
	warn: (message: string) => void,
): DecisionModelsConfig {
	if (value === undefined || value === null) return { servers: [], roles: {} };
	if (!isRecord(value)) {
		warn(`${where}: the configuration must be an object; ignored.`);
		return { servers: [], roles: {} };
	}
	const servers = new Map<string, DecisionServerConfig>();
	if (value.servers !== undefined) {
		if (!Array.isArray(value.servers)) {
			warn(`${where}: "servers" must be a list; ignored.`);
		} else {
			for (const entry of value.servers) {
				const server = parseServer(entry, where, warn);
				if (!server) continue;
				if (servers.has(server.name))
					warn(`${where}: server "${server.name}" is listed twice; the last one is used.`);
				servers.set(server.name, server);
			}
		}
	}
	const roles: Record<string, DecisionRoleBinding> = {};
	if (value.roles !== undefined) {
		if (!isRecord(value.roles)) {
			warn(`${where}: "roles" must be an object; ignored.`);
		} else {
			for (const [roleId, entry] of Object.entries(value.roles)) {
				const binding = parseBinding(roleId, entry, where, warn);
				if (binding) roles[roleId] = binding;
			}
		}
	}
	return { servers: [...servers.values()], roles };
}

/**
 * Lays `upper` over `lower`: a server of `upper` replaces the server of `lower` with the
 * same name, and a use of `upper` replaces the same use of `lower`.
 */
export function mergeDecisionModelsConfig(
	lower: DecisionModelsConfig,
	upper: DecisionModelsConfig,
): DecisionModelsConfig {
	const servers = new Map(lower.servers.map((server) => [server.name, server]));
	for (const server of upper.servers) servers.set(server.name, server);
	return { servers: [...servers.values()], roles: { ...lower.roles, ...upper.roles } };
}

/** One config file as a configuration; a missing or unreadable file gives an empty one. */
export function readConfigFile(file: string, warn: (message: string) => void): DecisionModelsConfig {
	if (!existsSync(file)) return { servers: [], roles: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf-8").replace(/^\uFEFF/u, ""));
	} catch (error) {
		warn(`${file}: could not be read (${error instanceof Error ? error.message : String(error)}); ignored.`);
		return { servers: [], roles: {} };
	}
	return parseDecisionModelsConfig(parsed, file, warn);
}

export interface ReadDecisionModelsConfigInput {
	agentDir: string;
	cwd: string;
	/** Whether the workspace is trusted. An untrusted workspace's file is not read. */
	trusted: boolean;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	warn: (message: string) => void;
}

/** The pi CLI's configuration: the user file, with the workspace file laid over it when trusted. */
export function readDecisionModelsConfig(input: ReadDecisionModelsConfigInput): DecisionModelsConfig {
	const user = readConfigFile(userDecisionModelsConfigPath(input.agentDir), input.warn);
	if (!input.trusted) return user;
	const workspace = readConfigFile(workspaceDecisionModelsConfigPath(input.cwd, input.configDirName), input.warn);
	return mergeDecisionModelsConfig(user, workspace);
}

/** The servers to register: those with at least one model. The others are reported once each. */
export function registrableServers(
	config: DecisionModelsConfig,
	warn: (message: string) => void,
): DecisionServerConfig[] {
	return config.servers.filter((server) => {
		if (server.models.length > 0) return true;
		warn(`server "${server.name}" has no "models"; it is not registered. List its model ids to register it.`);
		return false;
	});
}

function readRawConfigObject(file: string): Record<string, unknown> {
	if (!existsSync(file)) return {};
	const parsed: unknown = JSON.parse(readFileSync(file, "utf-8").replace(/^\uFEFF/u, ""));
	if (!isRecord(parsed)) throw new Error(`${file} does not hold a JSON object`);
	return parsed;
}

function writeRawConfigObject(file: string, value: Record<string, unknown>): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

/**
 * Binds a use to a model in one config file, or removes the binding when `binding` is
 * undefined. Other content of the file is kept. Throws when the file is not a JSON object.
 */
export function writeRoleBinding(file: string, roleId: string, binding: DecisionRoleBinding | undefined): void {
	const raw = readRawConfigObject(file);
	const roles = isRecord(raw.roles) ? { ...raw.roles } : {};
	if (binding) roles[roleId] = { provider: binding.provider, model: binding.model };
	else delete roles[roleId];
	raw.roles = roles;
	writeRawConfigObject(file, raw);
}

/**
 * Removes the server named `serverName` from the `servers` of one config file; other content is
 * kept. Returns false when the file does not list it. Throws when the file is not a JSON object.
 */
export function removeServerFromConfigFile(file: string, serverName: string): boolean {
	const raw = readRawConfigObject(file);
	if (!Array.isArray(raw.servers)) return false;
	const kept = raw.servers.filter(
		(entry: unknown) => !(isRecord(entry) && typeof entry.name === "string" && entry.name.trim() === serverName),
	);
	if (kept.length === raw.servers.length) return false;
	raw.servers = kept;
	writeRawConfigObject(file, raw);
	return true;
}

/**
 * Sets the `models` of a server listed in one config file. Returns false when the file
 * does not list the server. Throws when the file is not a JSON object.
 */
export function writeServerModels(file: string, serverName: string, models: readonly string[]): boolean {
	const raw = readRawConfigObject(file);
	if (!Array.isArray(raw.servers)) return false;
	let found = false;
	raw.servers = raw.servers.map((entry: unknown) => {
		if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.trim() !== serverName) return entry;
		found = true;
		return { ...entry, models: [...models] };
	});
	if (found) writeRawConfigObject(file, raw);
	return found;
}
