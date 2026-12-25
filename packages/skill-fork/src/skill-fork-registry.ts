/**
 * ForkableSkillRegistry: detects SKILL.md files with `context: fork`
 * and caches their metadata for the input and tool_result handlers.
 */

import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, loadSkills, parseFrontmatter, type Skill } from "@earendil-works/pi-coding-agent";
import {
	type ChildDeclaration,
	type EffortLevel,
	parseEffortLevel,
	parseForkSkillDeclaration,
	parseModelList,
} from "@gigamori/pi-child-session-core";

export interface ForkableSkillEntry {
	name: string;
	filePath: string;
	skillDir: string;
	/** Source scope from pi-mono SourceInfo: "user" = ~/.pi/skills, "project" = <cwd>/.pi/skills, "temporary" = ephemeral. */
	scope: "user" | "project" | "temporary";
	agent?: string;
	/** Ordered model fallback list (MF1/MF2): single value normalizes to length 1. */
	model?: string[];
	/** Host-configured execution effort, tried only after the model list is empty or exhausted. */
	effort?: EffortLevel;
	/** A present-but-unusable `effort:` value, kept so the fork can warn instead of dropping it silently. */
	invalidEffort?: string;
	arguments?: string[];
	shell?: "bash" | "powershell";
	/** allowed-tools / disallowed-tools / extensions (kebab-case dialect, decision 12). */
	declaration: ChildDeclaration;
}

interface SkillForkFrontmatter {
	context?: string;
	agent?: string;
	model?: string | string[];
	effort?: unknown;
	arguments?: string | string[];
	shell?: string;
	[key: string]: unknown;
}

/** Canonical map key of an absolute path: forward slashes, lowercased on every platform. */
function pathKey(absolutePath: string): string {
	return absolutePath.replace(/\\/g, "/").toLowerCase();
}

/** Map key of a path as written, resolved against `cwd` with `resolve` alone. */
function plainKey(filePath: string, cwd?: string): string {
	return pathKey(cwd ? resolve(cwd, filePath) : resolve(filePath));
}

// Pi's path rules for its file tools (coding-agent v1.11.0) are not exported from the package root
// (exports "." and "./rpc-entry"), so they are replicated: utils/paths.ts normalizePath with its
// default options (win32 shell drive paths, ~, file://; no @ strip, no Unicode-space conversion) and
// core/tools/path-utils.ts readCandidates, spellings, urlForms, forms, variants, isAbsence and
// resolveReadPath. The read tool opens the first candidate that names an entry, the path as written
// first. Follow pi if its procedure changes.
const WINDOWS_SHELL_DRIVE_PATH = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;

function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = WINDOWS_SHELL_DRIVE_PATH.exec(filePath);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

function normalizeToolPath(input: string): string {
	const normalized = process.platform === "win32" ? normalizeWindowsShellPath(input) : input;
	if (normalized === "~") return homedir();
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(homedir(), normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}

/** `filePath` placed in `cwd` as written (pi's `resolveToCwd`): `~`, `file://` and win32 drive paths only. */
function resolveToCwd(filePath: string, cwd: string): string {
	const normalized = normalizeToolPath(filePath);
	return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizeToolPath(cwd), normalized);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/** `filePath` and the spellings macOS gives names a model types otherwise (pi's `variants`). */
function variants(filePath: string): string[] {
	const decomposed = filePath.normalize("NFD");
	return [
		filePath,
		filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
		decomposed,
		filePath.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/** `path`'s variants, then those of `path` with its Unicode spaces as plain ones (pi's `forms`). */
function forms(path: string): string[] {
	return [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];
}

/** The changed spellings of file URL `href`, name by name (pi's `urlForms`); none for a malformed URL. */
function urlForms(href: string): string[] {
	let url: URL;
	let names: string[][];
	try {
		url = new URL(href);
		names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
	} catch {
		return [];
	}
	const changed = new Set<string>();
	for (let form = 1; form < names[0].length; form++) {
		if (names.every((name) => name[form] === name[0])) continue;
		const varied = new URL(url);
		varied.pathname = names.map((name) => encodeURIComponent(name[form]).replace(/%3A/gi, ":")).join("/");
		changed.add(varied.href);
	}
	return [...changed];
}

/** `filePath`'s spellings in the order tried, the path as written first (pi's `spellings`). */
function spellings(filePath: string): string[] {
	return filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);
}

/** The places `filePath` may name for a tool that needs an existing entry, in order, deduplicated (pi's `readCandidates`). */
function readCandidates(filePath: string, cwd: string): string[] {
	return [...new Set(spellings(filePath).map((spelling) => resolveToCwd(spelling, cwd)))];
}

/** A rejection saying a path names nothing: code `ENOENT` (pi's `isAbsence`). */
function isAbsence(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/**
 * The first of the candidates that names a local entry by `lstat`, else the path as written (pi's
 * `resolveReadPath`). A candidate whose `lstat` fails for another reason than absence counts as found:
 * the read tool's lookup stops there too.
 */
function resolveReadPath(filePath: string, cwd: string): string {
	const candidates = readCandidates(filePath, cwd);
	const found = candidates.find((candidate) => {
		try {
			lstatSync(candidate);
			return true;
		} catch (error) {
			return !isAbsence(error);
		}
	});
	return found ?? candidates[0];
}

/** Map key of the file pi's read tool opens for `filePath`, or undefined when pi's conversion throws. */
function readToolKey(filePath: string, cwd: string): string | undefined {
	try {
		return pathKey(resolveReadPath(filePath, cwd));
	} catch {
		return undefined;
	}
}

function parseNamedArguments(raw: string | string[] | undefined): string[] | undefined {
	if (!raw) return undefined;
	if (Array.isArray(raw)) return raw.map(String);
	return String(raw).split(/\s+/).filter(Boolean);
}

export class ForkableSkillRegistry {
	private byPath = new Map<string, ForkableSkillEntry>();
	private byName = new Map<string, ForkableSkillEntry>();

	constructor(cwd: string) {
		this.rebuild(cwd);
	}

	private rebuild(cwd: string): void {
		this.byPath.clear();
		this.byName.clear();

		const { skills } = loadSkills({ cwd, agentDir: getAgentDir(), skillPaths: [], includeDefaults: true });
		for (const skill of skills) {
			const entry = this.tryParseForkable(skill);
			if (entry) {
				this.byPath.set(plainKey(entry.filePath), entry);
				this.byName.set(entry.name, entry);
			}
		}
	}

	private tryParseForkable(skill: Skill): ForkableSkillEntry | null {
		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const { frontmatter } = parseFrontmatter<SkillForkFrontmatter>(content);

			if (frontmatter.context !== "fork") return null;

			const parsedEffort = parseEffortLevel(frontmatter.effort);
			const shell = frontmatter.shell === "powershell" ? ("powershell" as const) : ("bash" as const);

			return {
				name: skill.name,
				filePath: skill.filePath,
				skillDir: dirname(skill.filePath),
				scope: skill.sourceInfo.scope,
				agent: typeof frontmatter.agent === "string" ? frontmatter.agent : undefined,
				model: parseModelList(frontmatter.model),
				effort: parsedEffort.effort,
				invalidEffort: parsedEffort.invalid,
				arguments: parseNamedArguments(frontmatter.arguments),
				shell,
				declaration: parseForkSkillDeclaration(frontmatter),
			};
		} catch {
			return null;
		}
	}

	getByName(name: string): ForkableSkillEntry | undefined {
		return this.byName.get(name);
	}

	/**
	 * The entry whose SKILL.md `filePath` names: a spelling that matched with `resolve` alone still
	 * does, and so does one the read tool opens as the same file (`~`, `file://`, win32 shell drive
	 * paths, and, when the path as written names nothing, the first spelling the tool tries that does:
	 * Unicode spaces as plain ones, for one).
	 */
	getByPath(filePath: string, cwd?: string): ForkableSkillEntry | undefined {
		const plain = this.byPath.get(plainKey(filePath, cwd));
		if (plain) return plain;
		const key = readToolKey(filePath, cwd ?? process.cwd());
		return key === undefined ? undefined : this.byPath.get(key);
	}

	get size(): number {
		return this.byName.size;
	}
}
