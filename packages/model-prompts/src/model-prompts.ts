/**
 * Model-specific system prompt fragments, shared by the standalone pi CLI entry
 * (this package's `pi.extensions` file) and hosts that bundle the package (pi-studio).
 *
 * A `<agentDir>/model-prompts/*.md` file whose frontmatter `provider` / `model` globs
 * match the session's selected model has its body appended to the end of the system
 * prompt; nothing is appended otherwise. Hosts that gate project resources on trust
 * pass `exploreProject: true` to also read `<cwd>/.pi/model-prompts/` in a trusted
 * project; the standalone entry reads only the global directory.
 */

import { type Dirent, promises as fsp } from "node:fs";
import * as path from "node:path";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
	parseFrontmatter,
} from "@earendil-works/pi-coding-agent";

/** Directory name under the agent dir and under a project's `.pi/`. */
export const MODEL_PROMPTS_DIR = "model-prompts";

export interface ModelPromptsOptions {
	/** Where the global directory lives; defaults to pi's agent dir. */
	agentDir?: string;
	/**
	 * Also read `<cwd>/.pi/model-prompts/` when the host reports the project as trusted
	 * (`ctx.isProjectTrusted()`). Off by default: the standalone CLI entry reads only the
	 * global directory, whatever permissions the session has.
	 */
	exploreProject?: boolean;
	log?: (message: string) => void;
}

/** One frontmatter condition: a glob list, or undefined when the key is left out (any value). */
export type GlobList = readonly string[] | undefined;

export interface ModelPromptRule {
	provider: GlobList;
	model: GlobList;
	body: string;
}

/**
 * `*` matches any run of characters (a `/` included, since model ids can hold one), `?` one
 * character; everything else is literal. The whole value must match, case-sensitively.
 */
export function globToRegExp(glob: string): RegExp {
	let source = "";
	for (const ch of glob) {
		if (ch === "*") source += ".*";
		else if (ch === "?") source += ".";
		else source += ch.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
	}
	return new RegExp(`^${source}$`, "su");
}

function matchesList(list: GlobList, value: string): boolean {
	if (list === undefined) return true;
	return list.some((glob) => globToRegExp(glob).test(value));
}

/** Both keys must match (AND); within one key, any glob of its list (OR). */
export function ruleMatches(
	rule: Pick<ModelPromptRule, "provider" | "model">,
	model: { provider: string; id: string },
): boolean {
	return matchesList(rule.provider, model.provider) && matchesList(rule.model, model.id);
}

/**
 * Only a key that is left out means "any value". A key that is written with a null or empty value
 * (`model:`, `model: ~`, `model: ""`, `model: []`) is an error, so a half-written condition never
 * widens to every model.
 */
function toGlobList(frontmatter: Record<string, unknown>, key: string): GlobList | { error: string } {
	if (!Object.hasOwn(frontmatter, key)) return undefined;
	const value = frontmatter[key];
	const items = typeof value === "string" ? [value] : value;
	if (!Array.isArray(items) || items.length === 0 || items.some((item) => typeof item !== "string" || item === "")) {
		return {
			error: `"${key}" must be a non-empty string or a non-empty list of them (to match any value, leave the key out)`,
		};
	}
	return items as string[];
}

const QUOTE_GLOB_HINT = 'quote a glob that starts with anything but a letter or a digit, for example model: "*-mini"';

/**
 * Parse one file. Returns null for an empty body (nothing to add), or an error message when the
 * file cannot be used: broken frontmatter (the message says how to quote a glob), a key written
 * with a null or empty value, a malformed key, or neither key given (an append for every model is
 * what APPEND_SYSTEM.md is for).
 */
export function parseModelPromptFile(content: string): ModelPromptRule | null | { error: string } {
	let parsed: { frontmatter: Record<string, unknown>; body: string };
	try {
		parsed = parseFrontmatter<Record<string, unknown>>(content);
	} catch (e) {
		return {
			error: `frontmatter is not valid YAML: ${e instanceof Error ? e.message : String(e)} (${QUOTE_GLOB_HINT})`,
		};
	}
	const { frontmatter, body } = parsed;
	if (typeof frontmatter !== "object" || frontmatter === null || Array.isArray(frontmatter)) {
		return { error: "frontmatter is not a mapping" };
	}
	const provider = toGlobList(frontmatter, "provider");
	if (provider !== undefined && "error" in provider) return provider;
	const model = toGlobList(frontmatter, "model");
	if (model !== undefined && "error" in model) return model;
	if (provider === undefined && model === undefined) {
		return { error: 'neither "provider" nor "model" is set' };
	}
	const text = body.trim();
	if (text === "") return null;
	return { provider, model, body: text };
}

function errorCode(e: unknown): string | undefined {
	return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
}

/** The `*.md` files directly under `dir`, by name. A missing directory is an empty one. */
async function listMarkdown(dir: string, warn: (key: string, message: string) => void): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	let entries: Dirent[];
	try {
		entries = await fsp.readdir(dir, { withFileTypes: true });
	} catch (e) {
		const code = errorCode(e);
		if (code !== "ENOENT") warn(`dir:${dir}:${code}`, `cannot read ${dir}: ${String(e)}`);
		return files;
	}
	for (const entry of entries) {
		if (!entry.name.toLowerCase().endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		files.set(entry.name, path.join(dir, entry.name));
	}
	return files;
}

function compareNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The files to use, as `[name, path]` in name order (code units, so an upper-case name comes first).
 * A project file replaces every global file whose name equals its own ignoring case, because the
 * default file systems of Windows and macOS do not tell such names apart. Files on the same side
 * are never folded together.
 */
export function mergeModelPromptFiles(
	globalFiles: ReadonlyMap<string, string>,
	projectFiles: ReadonlyMap<string, string>,
): Array<[string, string]> {
	const replaced = new Set([...projectFiles.keys()].map((name) => name.toLowerCase()));
	const merged: Array<[string, string]> = [...projectFiles];
	for (const entry of globalFiles) {
		if (!replaced.has(entry[0].toLowerCase())) merged.push(entry);
	}
	return merged.sort((a, b) => compareNames(a[0], b[0]));
}

type Warn = (key: string, message: string) => void;

// Per extension host (the window, the web-host process, or one CLI process), not per extension
// instance: a new tab or session does not repeat a warning about a file version that was already
// reported.
const loggedKeys = new Set<string>();
const notifiedKeys = new Set<string>();

/**
 * A key is logged the first time it is seen. It is shown as a notification, once, in a session that
 * has a UI; a key a child session (no UI) saw first is still notified by a later main session.
 */
function emitWarning(
	log: (message: string) => void,
	ctx: Pick<ExtensionContext, "hasUI" | "ui">,
	key: string,
	message: string,
): void {
	const text = `[model-prompts] ${message}`;
	if (!loggedKeys.has(key)) {
		loggedKeys.add(key);
		log(text);
	}
	if (ctx.hasUI === true && !notifiedKeys.has(key)) {
		ctx.ui.notify(text, "warning");
		notifiedKeys.add(key);
	}
}

export function createModelPromptsExtension(options: ModelPromptsOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const globalDir = path.join(options.agentDir ?? getAgentDir(), MODEL_PROMPTS_DIR);
		const log = options.log ?? ((message: string) => console.warn(message));

		const readRule = async (file: string, warn: Warn): Promise<ModelPromptRule | null> => {
			let content: string;
			let mtime: number;
			try {
				const stat = await fsp.stat(file);
				if (!stat.isFile()) return null;
				mtime = stat.mtimeMs;
				content = await fsp.readFile(file, "utf8");
			} catch (e) {
				const code = errorCode(e);
				// Removed between the listing and the read: nothing to say.
				if (code !== "ENOENT") warn(`read:${file}:${code}`, `cannot read ${file}: ${String(e)}`);
				return null;
			}
			const result = parseModelPromptFile(content);
			if (result !== null && "error" in result) {
				warn(`parse:${file}:${mtime}`, `skipped ${file}: ${result.error}`);
				return null;
			}
			return result;
		};

		pi.on("before_agent_start", async (event, ctx) => {
			const model = ctx.model;
			if (!model) return undefined;

			// Read on every run, so an edited file applies from the next run without a reload. A project
			// file replaces the global file of the same name (case ignored), as pi's project SYSTEM.md
			// does. With project exploration off the project directory is not touched at all — the
			// untrusted short-circuit and the missing option take the same shape.
			const warn: Warn = (key, message) => emitWarning(log, ctx, key, message);
			const globalFiles = await listMarkdown(globalDir, warn);
			const projectFiles =
				options.exploreProject === true && ctx.isProjectTrusted()
					? await listMarkdown(path.join(ctx.cwd, CONFIG_DIR_NAME, MODEL_PROMPTS_DIR), warn)
					: new Map<string, string>();

			const bodies: string[] = [];
			for (const [, file] of mergeModelPromptFiles(globalFiles, projectFiles)) {
				const rule = await readRule(file, warn);
				if (rule && ruleMatches(rule, model)) bodies.push(rule.body);
			}
			if (bodies.length === 0) return undefined;
			return { systemPrompt: `${event.systemPrompt}\n\n${bodies.join("\n\n")}` };
		});
	};
}
