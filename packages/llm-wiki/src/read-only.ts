/**
 * Read-only form of the llm-wiki extension: option type and the pure helpers its
 * handlers and tools use (state-dir rule, pj root resolution, readable-root check).
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { toNativePath } from "./exec-bridge.js";

/**
 * Options that switch the extension into its read-only form.
 *
 * `isReadableRoot` is the host's readable-roots decision for an absolute path.
 * A wiki root for which it returns false is never searched. The host owns the
 * decision (the extension has no notion of the member's readable roots).
 *
 * `taskflowStateDir` is the directory that holds the session's taskflow state
 * (`<dir>/<sessionId>.json`), the value the host gives taskflow as
 * `TASKFLOW_STATE_DIR`. When omitted, the `TASKFLOW_STATE_DIR` variable of the
 * process environment is used. With neither, the project scope is skipped.
 */
export interface LlmWikiReadOnlyOptions {
	isReadableRoot: (absolutePath: string) => boolean;
	taskflowStateDir?: string;
}

export interface ResolvedWiki {
	root: string;
	scope: string;
}

const STATE_DIR_ENV = "TASKFLOW_STATE_DIR";
const PROJECT_ROOTS_ENV = "TASKFLOW_PROJECT_ROOTS";
const MARKER_NAME = ".llmwiki";
const DEFAULT_SCHEMA_NAME = "SCHEMA.md";
// Mirrors wiki_root_resolver.PROJECT_WIKI_SUBDIR / PROJECTS_DIRNAME.
const PROJECT_WIKI_SUBDIR = "wiki";
const PROJECTS_DIRNAME = "_projects";

/**
 * The taskflow read-only state directory: `configured` (else `TASKFLOW_STATE_DIR`) as an absolute path,
 * or undefined when blank or when a path component is `_projects` (a session that keeps no state).
 * Mirrors taskflow's `readonly_state_dir`.
 */
export function readOnlyStateDir(
	cwd: string,
	configured: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const raw = (configured ?? env[STATE_DIR_ENV] ?? "").trim();
	if (raw === "") return undefined;
	const path = resolve(cwd, raw);
	return path
		.toLowerCase()
		.split(/[\\/]+/)
		.includes(PROJECTS_DIRNAME)
		? undefined
		: path;
}

/** The `project` of `<stateDir>/<sessionId>.json`, or undefined when absent, unreadable or unusable. */
export function readStateProject(stateDir: string, sessionId: string): string | undefined {
	const stateFile = join(stateDir, `${sessionId}.json`);
	const inside = relative(stateDir, stateFile);
	if (sessionId === "" || inside.startsWith("..") || isAbsolute(inside) || /[\\/]/.test(inside)) return undefined;
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(stateFile, "utf-8"));
	} catch {
		return undefined;
	}
	// Trust boundary: a state file is JSON written by another process.
	const project = typeof data === "object" && data !== null ? (data as { project?: unknown }).project : undefined;
	return typeof project === "string" && project.trim() !== "" ? project.trim() : undefined;
}

/** Project-root containers: `$TASKFLOW_PROJECT_ROOTS` split on `;`, else `<cwd>/_projects`. */
export function projectRoots(cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const roots = (env[PROJECT_ROOTS_ENV] ?? "")
		.split(";")
		.filter((token) => token.trim() !== "")
		.map((token) => resolve(cwd, token));
	return roots.length > 0 ? roots : [join(cwd, PROJECTS_DIRNAME)];
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * The pj scope: `<projectRoot>/<project>/wiki` carrying a `.llmwiki` marker, for the project named by
 * the session's state file in the read-only state directory. Undefined when any link is missing.
 */
export function resolveProjectWiki(
	cwd: string,
	sessionId: string,
	configuredStateDir: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): ResolvedWiki | undefined {
	const stateDir = readOnlyStateDir(cwd, configuredStateDir, env);
	if (stateDir === undefined) return undefined;
	const project = readStateProject(stateDir, sessionId);
	if (project === undefined) return undefined;
	for (const container of projectRoots(cwd, env)) {
		const candidate = join(container, project, PROJECT_WIKI_SUBDIR);
		if (isFile(join(candidate, MARKER_NAME))) return { root: candidate, scope: "pj" };
	}
	return undefined;
}

/** Parse `resolve-root` stdout (`<root>\n<scope>\n`); undefined when it is not that shape. */
export function parseResolveRootStdout(stdout: string): ResolvedWiki | undefined {
	const newlineIdx = stdout.indexOf("\n");
	if (newlineIdx === -1) return undefined;
	const root = stdout.slice(0, newlineIdx).trim();
	const scope = stdout.slice(newlineIdx + 1).trim();
	return root === "" || scope === "" ? undefined : { root, scope };
}

/** A root given as an argument, as an absolute native path. */
export function absoluteRoot(root: string, cwd: string): string {
	return resolve(cwd, toNativePath(root));
}

/**
 * Whether the host's readable-roots decision accepts `absoluteRoot`. The path as given and, when it
 * differs, its real path (symlink, junction) must both be accepted.
 */
export function isRootReadable(absoluteRootPath: string, isReadableRoot: (absolutePath: string) => boolean): boolean {
	if (!isReadableRoot(absoluteRootPath)) return false;
	let real: string;
	try {
		real = realpathSync(absoluteRootPath);
	} catch {
		return true;
	}
	return real === absoluteRootPath || isReadableRoot(real);
}

/**
 * Whether the wiki's SCHEMA config selects the qmd search backend. `search` with that backend
 * builds and refreshes an index inside the wiki, which a read-only session must not do.
 * Reads the marker's `schema:` file the way the Python resolver does and looks for the
 * `search_backend: qmd` line of its `config:` block.
 */
export function wikiSelectsQmdBackend(root: string): boolean {
	try {
		const marker = readFileSync(join(root, MARKER_NAME), "utf-8");
		const schemaLine = marker.split(/\r?\n/).find((line) => /^\s*schema:/.test(line));
		const schemaName =
			schemaLine
				?.replace(/^\s*schema:\s*/, "")
				.replace(/^['"]|['"]\s*$/g, "")
				.trim() || DEFAULT_SCHEMA_NAME;
		const schemaPath = join(root, schemaName);
		if (!existsSync(schemaPath)) return false;
		return /^\s+search_backend:\s*['"]?qmd\b/im.test(readFileSync(schemaPath, "utf-8"));
	} catch {
		return false;
	}
}

/** The `[wiki-active]` look-up paragraph of the read-only form: the tool to call, not a command. */
export function composeReadOnlyLookupLine(root: string): string {
	return (
		`look-up tool: wiki_search (root defaults to the active wiki ${root}). Pass \`q\` with the ` +
		'distinctive nouns and identifiers the pages would contain, separated by spaces (for example "retry ' +
		'backoff 上限"; Japanese and English phrasings may be mixed). Before you answer something the wiki ' +
		"may hold, call it and Read the pages that look relevant. It returns one block per matching page, " +
		"best first: a header line `<tier> <rel_path>` (the path is relative to the wiki root), the matched " +
		"terms, and the matching lines. Do not search the wiki with grep, rg, findstr or any other way. " +
		"This session cannot write to the wiki."
	);
}
