/**
 * config: the CLI entry's subagent settings, read from `<agentDir>/extensions/subagent/config.json` (the global
 * layer) and, for a trusted project, `<cwd>/<configDirName>/extensions/subagent/config.json` (the workspace layer).
 * A valid value of the workspace layer replaces the global one key by key; a key only the user may set is ignored,
 * with a warning, in the workspace layer. The settings shared with skill-fork live in the child-session config of
 * `@gigamori/pi-child-session-core`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentScope, parseExplicitModelChannel } from "@gigamori/pi-child-session-core";
import type { ContextMode, ExplicitModelChannel } from "./types.js";

export interface SubagentConfig {
	/** Default of the tool's `agentScope`. Unset: the tool's own default, `"user"`. */
	agentScope?: AgentScope;
	/** Default of the tool's `contextMode`. */
	contextMode: ContextMode;
	/** The explicit per-call model channel. Unset: off. */
	explicitModels?: ExplicitModelChannel;
	/** Whether a child may get a nested subagent tool. */
	nested: boolean;
	/** Ceiling of the nesting depth, counted from the session that loaded the default entry. */
	depthLimit: number;
}

/** Where the config layers are read from. */
export interface SubagentConfigScope {
	/** pi's agent directory (the global layer). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	/** The session's working directory. Omitted: only the global layer is read. */
	cwd?: string;
	/** Whether that project is trusted. The workspace layer is read only when true. */
	projectTrusted?: boolean;
}

/** `<agentDir>/extensions/subagent/config.json` — the global layer. */
export function subagentConfigPath(agentDir: string): string {
	return path.join(agentDir, "extensions", "subagent", "config.json");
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

/** Keys that grant more than a workspace may: a trusted workspace still cannot set them. */
const USER_ONLY_KEYS = ["explicitModels", "nested", "depthLimit"] as const;

/** Apply one layer's valid values over `config`, warning about every value it does not use. */
function applyLayer(
	config: SubagentConfig,
	layer: { path: string; record: Record<string, unknown> },
	workspace: boolean,
	globalPath: string,
	warn: (message: string) => void,
): void {
	const { record } = layer;
	const { agentScope, contextMode } = record;
	if (agentScope !== undefined) {
		if (agentScope === "user" || agentScope === "project" || agentScope === "both") config.agentScope = agentScope;
		else warn(`invalid agentScope in ${layer.path} — ignored`);
	}
	if (contextMode !== undefined) {
		if (contextMode === "none" || contextMode === "inherit" || contextMode === "handoff") {
			config.contextMode = contextMode;
		} else {
			warn(`invalid contextMode in ${layer.path} — ignored`);
		}
	}
	if (workspace) {
		for (const key of USER_ONLY_KEYS) {
			if (record[key] !== undefined) warn(`${key} in ${layer.path} can be set only in ${globalPath} — ignored`);
		}
		return;
	}
	if (record.explicitModels !== undefined) {
		const parsed = parseExplicitModelChannel(record.explicitModels);
		if (parsed.errors.length > 0) {
			warn(`invalid explicitModels in ${layer.path}: ${parsed.errors.join("; ")} — ignored`);
		} else if (parsed.channel === undefined) {
			delete config.explicitModels;
		} else {
			config.explicitModels = parsed.channel;
		}
	}
	if (record.nested !== undefined) {
		if (typeof record.nested === "boolean") config.nested = record.nested;
		else warn(`invalid nested in ${layer.path} — ignored`);
	}
	if (record.depthLimit !== undefined) {
		if (Number.isInteger(record.depthLimit) && (record.depthLimit as number) >= 0) {
			config.depthLimit = record.depthLimit as number;
		} else {
			warn(`invalid depthLimit in ${layer.path} — ignored`);
		}
	}
}

/**
 * Resolve the config from its layers: defaults, then the global file, then the workspace file of a trusted project.
 * A missing file is skipped silently; an unreadable file or malformed JSON warns and the whole layer is skipped; an
 * invalid value warns and leaves the value below it in place. Keys this file does not define are ignored without a
 * warning.
 */
export function resolveSubagentConfig(scope: SubagentConfigScope, warn: (message: string) => void): SubagentConfig {
	const globalPath = subagentConfigPath(scope.agentDir);
	const layers: { path: string; workspace: boolean }[] = [{ path: globalPath, workspace: false }];
	if (scope.cwd !== undefined && scope.projectTrusted === true) {
		layers.push({
			path: path.join(scope.cwd, scope.configDirName, "extensions", "subagent", "config.json"),
			workspace: true,
		});
	}
	const config: SubagentConfig = { contextMode: "none", nested: false, depthLimit: 2 };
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
