/**
 * config: the CLI entries' settings, read from `<agentDir>/extensions/taskflow/config.json` (the global layer) and,
 * for a trusted project, `<cwd>/<configDirName>/extensions/taskflow/config.json` (the workspace layer). A valid value
 * of the workspace layer replaces the global one key by key; a key only the user may set is ignored, with a warning,
 * in the workspace layer.
 *
 * Nine keys are shared with the Claude Code plugin through environment variables. The default entry writes them to
 * `process.env`, where the hooks and the scripts the model runs read them: the config's value when it has one, else
 * the value the process started with. The other keys reach the extension through `TaskflowOptions`.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface TaskflowConfig {
	reminderMode?: "full" | "manifest";
	sweepMax?: number;
	contextDoneRowsMax?: number;
	notesPush?: "off" | "lexical" | "auto";
	qmdTimeout?: number;
	qmdBin?: string;
	lockTimeout?: number;
	lockStale?: number;
	projectRoots?: string;
	/** `routerProvider` and `routerModel`: set only when one layer gives both. */
	router?: { provider: string; model: string };
	hookTimeoutMs?: number;
	agentToolTimeoutMs?: number;
}

/** Where the config layers are read from. */
export interface TaskflowConfigScope {
	/** pi's agent directory (the global layer). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	/** The session's working directory. Omitted: only the global layer is read. */
	cwd?: string;
	/** Whether that project is trusted. The workspace layer is read only when true. */
	projectTrusted?: boolean;
}

type ScalarKey = Exclude<keyof TaskflowConfig, "router">;

/** Node's `setTimeout` treats any larger delay as 1 ms. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function isNonNegativeInteger(value: unknown): boolean {
	return Number.isInteger(value) && (value as number) >= 0;
}

function isNonNegativeFinite(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/**
 * Each scalar key's check and whether a workspace may set it. Counts are integers because the hooks parse them with
 * Python's `int()`; `qmdTimeout` is positive because the hook ignores any other value.
 */
const SCALAR_KEYS: Record<ScalarKey, { valid: (value: unknown) => boolean; userOnly: boolean }> = {
	reminderMode: { valid: (value) => value === "full" || value === "manifest", userOnly: false },
	sweepMax: { valid: isNonNegativeInteger, userOnly: true },
	contextDoneRowsMax: { valid: isNonNegativeInteger, userOnly: false },
	notesPush: { valid: (value) => value === "off" || value === "lexical" || value === "auto", userOnly: false },
	qmdTimeout: { valid: isPositiveFinite, userOnly: false },
	qmdBin: { valid: isNonEmptyString, userOnly: true },
	lockTimeout: { valid: isNonNegativeFinite, userOnly: true },
	lockStale: { valid: isNonNegativeFinite, userOnly: true },
	projectRoots: { valid: isNonEmptyString, userOnly: true },
	hookTimeoutMs: {
		valid: (value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_TIMER_DELAY_MS,
		userOnly: false,
	},
	agentToolTimeoutMs: { valid: (value) => Number.isInteger(value) && (value as number) >= 1, userOnly: false },
};

/** The keys shared with the Claude Code plugin, each with the environment variable its hooks and scripts read. */
export const SHARED_ENV_VARS: readonly { key: ScalarKey; name: string }[] = [
	{ key: "reminderMode", name: "TASKFLOW_GUIDELINES_REMINDER" },
	{ key: "sweepMax", name: "TASKFLOW_SWEEP_MAX" },
	{ key: "contextDoneRowsMax", name: "TASKFLOW_CONTEXT_DONE_ROWS_MAX" },
	{ key: "notesPush", name: "TASKFLOW_NOTES_PUSH" },
	{ key: "qmdTimeout", name: "TASKFLOW_QMD_TIMEOUT" },
	{ key: "qmdBin", name: "TASKFLOW_QMD_BIN" },
	{ key: "lockTimeout", name: "TASKFLOW_LOCK_TIMEOUT" },
	{ key: "lockStale", name: "TASKFLOW_LOCK_STALE" },
	{ key: "projectRoots", name: "TASKFLOW_PROJECT_ROOTS" },
];

/** `<agentDir>/extensions/taskflow/config.json` — the global layer. */
export function taskflowConfigPath(agentDir: string): string {
	return path.join(agentDir, "extensions", "taskflow", "config.json");
}

type ConfigLayer =
	| { path: string; state: "absent" }
	| { path: string; state: "unreadable"; error: string }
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
		return { path: filePath, state: "unreadable", error: errorMessageOf(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { path: filePath, state: "unreadable", error: errorMessageOf(error) };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { path: filePath, state: "unreadable", error: "the top level is not a JSON object" };
	}
	return { path: filePath, state: "loaded", record: parsed as Record<string, unknown> };
}

/** Apply one layer's valid values over `config`, warning about every value it does not use. */
function applyLayer(
	config: TaskflowConfig,
	layer: { path: string; record: Record<string, unknown> },
	workspace: boolean,
	globalPath: string,
	warn: (message: string) => void,
): void {
	const { record } = layer;
	for (const [key, rule] of Object.entries(SCALAR_KEYS) as [ScalarKey, (typeof SCALAR_KEYS)[ScalarKey]][]) {
		const value = record[key];
		if (value === undefined) continue;
		if (workspace && rule.userOnly) {
			warn(`${key} in ${layer.path} can be set only in ${globalPath} — ignored`);
			continue;
		}
		if (!rule.valid(value)) {
			warn(`invalid ${key} in ${layer.path} — ignored`);
			continue;
		}
		(config as Record<ScalarKey, unknown>)[key] = value;
	}
	const { routerProvider: provider, routerModel: model } = record;
	if (provider === undefined && model === undefined) return;
	if (provider !== undefined && !isNonEmptyString(provider)) warn(`invalid routerProvider in ${layer.path} — ignored`);
	if (model !== undefined && !isNonEmptyString(model)) warn(`invalid routerModel in ${layer.path} — ignored`);
	if (isNonEmptyString(provider) && isNonEmptyString(model)) {
		config.router = { provider, model };
	} else if (isNonEmptyString(provider) || isNonEmptyString(model)) {
		warn(`routerProvider and routerModel in ${layer.path} must be set together — ignored`);
	}
}

/**
 * Resolve the config from its layers: the global file, then the workspace file of a trusted project. A missing file
 * is skipped silently; an unreadable file or malformed JSON warns and the whole layer is skipped; an invalid value
 * warns and leaves the value below it in place. Keys this file does not define are ignored without a warning.
 */
export function resolveTaskflowConfig(scope: TaskflowConfigScope, warn: (message: string) => void): TaskflowConfig {
	const globalPath = taskflowConfigPath(scope.agentDir);
	const layers: { path: string; workspace: boolean }[] = [{ path: globalPath, workspace: false }];
	if (scope.cwd !== undefined && scope.projectTrusted === true) {
		layers.push({
			path: path.join(scope.cwd, scope.configDirName, "extensions", "taskflow", "config.json"),
			workspace: true,
		});
	}
	const config: TaskflowConfig = {};
	for (const { path: filePath, workspace } of layers) {
		const layer = readConfigLayer(filePath);
		if (layer.state === "absent") continue;
		if (layer.state === "unreadable") {
			warn(`failed to read ${layer.path}: ${layer.error} — the file is ignored`);
			continue;
		}
		applyLayer(config, layer, workspace, globalPath, warn);
	}
	return config;
}

/** The record of the shared variables' values at process start, kept on `globalThis` across module reloads. */
const ORIGINAL_ENV_KEY = Symbol.for("@gigamori/pi-taskflow:original-env");

/**
 * The shared variables' values as the process started with them. The first call in a process records them; every
 * later call, a module re-evaluated by `/reload` included, returns that record, so a value this package wrote is
 * never taken for one the process started with.
 */
export function originalSharedEnv(): Readonly<Record<string, string | undefined>> {
	const store = globalThis as unknown as Record<symbol, Record<string, string | undefined> | undefined>;
	const recorded = store[ORIGINAL_ENV_KEY];
	if (recorded) return recorded;
	const snapshot = Object.fromEntries(SHARED_ENV_VARS.map(({ name }) => [name, process.env[name]]));
	store[ORIGINAL_ENV_KEY] = snapshot;
	return snapshot;
}

/**
 * Write each shared variable to `process.env`: the config's value, else the value the process started with; delete
 * the variable when neither has one.
 */
export function applySharedEnv(config: TaskflowConfig, original: Readonly<Record<string, string | undefined>>): void {
	for (const { key, name } of SHARED_ENV_VARS) {
		const value = config[key] ?? original[name];
		if (value === undefined) {
			delete process.env[name];
		} else {
			process.env[name] = String(value);
		}
	}
}
