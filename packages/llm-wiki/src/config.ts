/**
 * CLI configuration of the llm-wiki extension.
 *
 * The user-global file `<agentDir>/extensions/llm-wiki/config.json` is always
 * read; the workspace file `<cwd>/<configDirName>/extensions/llm-wiki/config.json`
 * is read only for a trusted project and replaces the global value key by key.
 * Every key of this file may be set by a trusted workspace.
 *
 * This module takes `configDirName` as a parameter instead of importing pi's
 * `CONFIG_DIR_NAME`: a static runtime import of `@earendil-works/pi-coding-agent`
 * would break the physically vendored copy (see the import-block comment in
 * index.ts).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_EXEC_TIMEOUT_MS } from "./exec-bridge.js";

export interface LlmWikiConfig {
	/** Timeout of one llmwiki subprocess in milliseconds; defaults to DEFAULT_EXEC_TIMEOUT_MS. */
	execTimeoutMs: number;
}

/** Where the config layers are read from. */
export interface LlmWikiConfigScope {
	/** pi's agent directory (the global layer). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	/** The session's working directory. */
	cwd: string;
	/** Whether that project is trusted. The workspace layer is read only when true. */
	projectTrusted: boolean;
}

/** `<agentDir>/extensions/llm-wiki/config.json` — the global layer. */
export function llmWikiConfigPath(agentDir: string): string {
	return join(agentDir, "extensions", "llm-wiki", "config.json");
}

/** `<cwd>/<configDirName>/extensions/llm-wiki/config.json` — the workspace layer. */
export function projectLlmWikiConfigPath(cwd: string, configDirName: string): string {
	return join(cwd, configDirName, "extensions", "llm-wiki", "config.json");
}

type ConfigLayer =
	| { path: string; state: "absent" }
	| { path: string; state: "invalid"; error: string }
	| { path: string; state: "loaded"; record: Record<string, unknown> };

function readConfigLayer(filePath: string): ConfigLayer {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: filePath, state: "absent" };
		return { path: filePath, state: "invalid", error: error instanceof Error ? error.message : String(error) };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return { path: filePath, state: "invalid", error: error instanceof Error ? error.message : String(error) };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { path: filePath, state: "invalid", error: "the top level is not a JSON object" };
	}
	return { path: filePath, state: "loaded", record: parsed as Record<string, unknown> };
}

/**
 * Resolve the config from its layers: defaults, then the global file, then the
 * workspace file of a trusted project. A valid value of an upper layer replaces
 * the value below it. A missing file is skipped silently. An invalid value warns
 * and leaves the value below it in place; an unreadable file or malformed JSON
 * warns and the whole layer is skipped. Keys this file does not define are
 * ignored without a warning.
 */
export function resolveLlmWikiConfig(scope: LlmWikiConfigScope, warn: (message: string) => void): LlmWikiConfig {
	const config: LlmWikiConfig = { execTimeoutMs: DEFAULT_EXEC_TIMEOUT_MS };
	const paths = [llmWikiConfigPath(scope.agentDir)];
	if (scope.projectTrusted) paths.push(projectLlmWikiConfigPath(scope.cwd, scope.configDirName));
	for (const filePath of paths) {
		const layer = readConfigLayer(filePath);
		if (layer.state === "absent") continue;
		if (layer.state === "invalid") {
			warn(`failed to read ${layer.path}: ${layer.error} — the file is ignored`);
			continue;
		}
		const value = layer.record.execTimeoutMs;
		if (value === undefined) continue;
		if (typeof value === "number" && Number.isFinite(value) && value > 0) config.execTimeoutMs = value;
		else warn(`invalid execTimeoutMs in ${layer.path} (expected a positive finite number) — ignored`);
	}
	return config;
}
