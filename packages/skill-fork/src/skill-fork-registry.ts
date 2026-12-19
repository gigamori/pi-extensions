/**
 * ForkableSkillRegistry: detects SKILL.md files with `context: fork`
 * and caches their metadata for the input and tool_result handlers.
 */

import { readFileSync } from "node:fs";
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

// Pi's `resolveToCwd` (utils/paths.ts), which its read tool applies to `path`, is not exported
// from the package root, so it is replicated: Unicode spaces to ASCII, a leading `@` dropped, a
// win32 shell drive path (`/c/…`, `/mnt/c/…`, `/cygdrive/c/…`), `~` and `file://` converted, then a
// relative result resolved against the likewise-converted cwd. Follow pi if its procedure changes.
const UNICODE_SPACES = /[  -   　]/g;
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

/** Map key of the file pi's read tool opens for `filePath`, or undefined when pi's conversion throws. */
function readToolKey(filePath: string, cwd: string): string | undefined {
	try {
		let normalized = filePath.replace(UNICODE_SPACES, " ");
		if (normalized.startsWith("@")) normalized = normalized.slice(1);
		normalized = normalizeToolPath(normalized);
		return pathKey(isAbsolute(normalized) ? resolve(normalized) : resolve(normalizeToolPath(cwd), normalized));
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
	 * does, and so does one the read tool resolves to the same file (`@`, `~`, `file://`, Unicode
	 * spaces, win32 shell drive paths).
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
