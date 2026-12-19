/**
 * Shared host configuration for in-process child sessions.
 *
 * One config file feeds every child-session consumer (subagent, skill-fork),
 * so the settings both of them follow are configured in a single place
 * instead of per extension. The user-global file is always read; the
 * workspace file is read only for a trusted project and replaces the global
 * value key by key. Every key of this file may be set by a trusted workspace.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type DelegationPolicy, delegationSettings } from "./delegation.js";
import { type ExecutionProfiles, parseExecutionProfiles } from "./execution-profiles.js";
import type { ExplicitModelChannel, ExplicitModelRef } from "./models.js";
import { DEFAULT_CHILD_TIMEOUT_SECONDS, DEFAULT_STOP_GRACE_SECONDS, isValidTimerSeconds } from "./run-control.js";

/** Which agent directories a child-session consumer may discover agent defs from. */
export type AgentScope = "user" | "project" | "both";

export interface ChildSessionConfig {
	executionProfiles: ExecutionProfiles;
	/** Maximum time to wait for a requested child stop; defaults to 30 seconds. */
	stopGraceSeconds: number;
	/** Default and upper bound of one delegated child run in seconds; defaults to 3300. */
	timeoutSeconds: number;
}

/** Where the config layers are read from. */
export interface ChildSessionConfigScope {
	/** pi's agent directory (the global layer). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	/** The session's working directory. Omitted: only the global layer is read. */
	cwd?: string;
	/** Whether that project is trusted. The workspace layer is read only when true. */
	projectTrusted?: boolean;
}

/** `<agentDir>/extensions/child-session/config.json` — the global layer. */
export function childSessionConfigPath(agentDir: string): string {
	return path.join(agentDir, "extensions", "child-session", "config.json");
}

/** `<cwd>/<configDirName>/extensions/child-session/config.json` — the workspace layer. */
function projectChildSessionConfigPath(cwd: string, configDirName: string): string {
	return path.join(cwd, configDirName, "extensions", "child-session", "config.json");
}

type ConfigLayer =
	| { path: string; state: "absent" }
	| { path: string; state: "invalid" | "unobservable"; error: string }
	| { path: string; state: "loaded"; record: Record<string, unknown> };

function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readConfigLayer(filePath: string): ConfigLayer {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: filePath, state: "absent" };
		return { path: filePath, state: "unobservable", error: errorMessageOf(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { path: filePath, state: "invalid", error: errorMessageOf(error) };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { path: filePath, state: "invalid", error: "the top level is not a JSON object" };
	}
	return { path: filePath, state: "loaded", record: parsed as Record<string, unknown> };
}

/** The layers in the order they apply: global, then the workspace of a trusted project. */
function readConfigLayers(scope: ChildSessionConfigScope): ConfigLayer[] {
	const layers = [readConfigLayer(childSessionConfigPath(scope.agentDir))];
	if (scope.cwd !== undefined && scope.projectTrusted === true) {
		layers.push(readConfigLayer(projectChildSessionConfigPath(scope.cwd, scope.configDirName)));
	}
	return layers;
}

export interface ExplicitModelChannelParseResult {
	channel: ExplicitModelChannel | undefined;
	errors: string[];
}

function parseExplicitModelRef(value: unknown, label: string, errors: string[]): ExplicitModelRef | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push(`${label} must be an object`);
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const model = typeof record.model === "string" && record.model.trim() !== "" ? record.model.trim() : undefined;
	const provider =
		typeof record.provider === "string" && record.provider.trim() !== "" ? record.provider.trim() : undefined;
	if (!model) errors.push(`${label}.model must be a non-empty string`);
	if (record.provider !== undefined && !provider) {
		errors.push(`${label}.provider must be a non-empty string when supplied`);
	}
	if (!model || (record.provider !== undefined && !provider)) return undefined;
	return { model, ...(provider === undefined ? {} : { provider }) };
}

function parseExplicitModelModels(value: unknown, label: string): ExplicitModelChannelParseResult {
	if (!Array.isArray(value)) {
		return { channel: undefined, errors: [`${label} must be an array of { model, provider? } objects`] };
	}
	if (value.length === 0) {
		return {
			channel: undefined,
			errors: [`${label} must not be an empty array — omit the field to disable the channel`],
		};
	}
	const errors: string[] = [];
	const models = value.map((entry, index) => parseExplicitModelRef(entry, `${label}[${index}]`, errors));
	if (errors.length > 0 || models.some((model) => model === undefined)) {
		return { channel: undefined, errors: errors.length > 0 ? errors : [`${label} contains invalid entries`] };
	}
	return { channel: { source: "list", models: models as ExplicitModelRef[] }, errors: [] };
}

/**
 * Parse the config-file / settings value of the explicit model channel:
 * `"registry"` or a non-empty array of `{ model, provider? }` objects.
 * An already-parsed channel object is accepted too, so hosts can re-validate
 * a value they parsed earlier (idempotent).
 * Unset (`undefined`/null/empty string) is a valid off. Anything else is
 * all-or-nothing: any error yields undefined (off) plus the error strings.
 */
export function parseExplicitModelChannel(value: unknown): ExplicitModelChannelParseResult {
	if (value === undefined || value === null || value === "") return { channel: undefined, errors: [] };
	if (value === "registry") return { channel: { source: "registry" }, errors: [] };
	if (Array.isArray(value)) return parseExplicitModelModels(value, "explicitModels");
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (record.source === "registry") return { channel: { source: "registry" }, errors: [] };
		if (record.source === "list") return parseExplicitModelModels(record.models, "explicitModels.models");
	}
	return {
		channel: undefined,
		errors: ['explicitModels must be "registry" or an array of { model, provider? } objects'],
	};
}

type ConfigurationState = "configured" | "absent" | "invalid" | "unobservable";

/** Higher is worse: the state a set of layers reports is that of its worst layer. */
const CONFIGURATION_STATE_RANK: Record<ConfigurationState, number> = {
	absent: 0,
	configured: 1,
	unobservable: 2,
	invalid: 3,
};

/**
 * Read the public setting state without collapsing unreadable/invalid configuration into absence.
 * `settings` follows the same layering as {@link resolveChildSessionConfig}; `configurationState`
 * is the worst state among the layers read.
 */
export function observeChildSessionSettings(scope: ChildSessionConfigScope): {
	settings: DelegationPolicy["settings"];
	configurationState: ConfigurationState;
} {
	let configurationState: ConfigurationState = "absent";
	let profiles: ExecutionProfiles | undefined;
	for (const layer of readConfigLayers(scope)) {
		let state: ConfigurationState;
		if (layer.state === "loaded") {
			const parsed = layer.record.profiles === undefined ? undefined : parseExecutionProfiles(layer.record.profiles);
			if (parsed && parsed.errors.length > 0) {
				state = "invalid";
			} else {
				state = "configured";
				if (parsed) profiles = parsed.profiles;
			}
		} else {
			state = layer.state;
		}
		if (CONFIGURATION_STATE_RANK[state] > CONFIGURATION_STATE_RANK[configurationState]) configurationState = state;
	}
	const otherwise = profiles ? "unset" : configurationState === "configured" ? "absent" : configurationState;
	return { settings: delegationSettings(profiles ?? {}, otherwise), configurationState };
}

/**
 * Resolve the shared config from its layers: defaults, then the global file, then the workspace
 * file of a trusted project. A valid value of an upper layer replaces the value below it, key by
 * key. A missing file is skipped silently. An invalid value warns and leaves the value below it in
 * place; an unreadable file or malformed JSON warns and the whole layer is skipped. Keys this file
 * does not define are ignored without a warning. `warn` defaults to console.warn; consumers pass
 * their own prefixed sink so the message names the extension the user is configuring.
 */
export function resolveChildSessionConfig(
	scope: ChildSessionConfigScope,
	warn: (message: string) => void = (message) => console.warn(message),
): ChildSessionConfig {
	const config: ChildSessionConfig = {
		executionProfiles: {},
		stopGraceSeconds: DEFAULT_STOP_GRACE_SECONDS,
		timeoutSeconds: DEFAULT_CHILD_TIMEOUT_SECONDS,
	};
	for (const layer of readConfigLayers(scope)) {
		if (layer.state === "absent") continue;
		if (layer.state !== "loaded") {
			warn(`failed to read ${layer.path}: ${layer.error} — the file is ignored`);
			continue;
		}
		const { record } = layer;
		if (record.profiles !== undefined) {
			const profiles = parseExecutionProfiles(record.profiles);
			if (profiles.errors.length > 0) {
				warn(`invalid profiles in ${layer.path}: ${profiles.errors.join("; ")} — ignored`);
			} else {
				config.executionProfiles = profiles.profiles;
			}
		}
		if (record.stopGraceSeconds !== undefined) {
			if (isValidTimerSeconds(record.stopGraceSeconds)) config.stopGraceSeconds = record.stopGraceSeconds;
			else warn(`invalid stopGraceSeconds in ${layer.path} — ignored`);
		}
		if (record.timeoutSeconds !== undefined) {
			if (isValidTimerSeconds(record.timeoutSeconds)) config.timeoutSeconds = record.timeoutSeconds;
			else warn(`invalid timeoutSeconds in ${layer.path} — ignored`);
		}
	}
	return config;
}
