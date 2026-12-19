/**
 * skills-gen: generate the two skills the vendor plugin ships, replacing
 * `${CLAUDE_PLUGIN_ROOT}` with the resolved vendorRoot (D-6, §6.3). Also
 * builds the resources_discover return value naming the generated dirs.
 *
 * Generation is disk-based throughout (read the target file, hash-compare,
 * write only on a mismatch) — there is no in-memory cache to reset at
 * session_start (D-9): a fresh read+hash on every call already gives the
 * "reset" behaviour for free, and it is what makes the hash check correct
 * across process restarts, not just within one.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TaskflowLogFn } from "./hook-runner.js";
import { expandPluginRoot } from "./plugin-root.js";

const SKILL_NAMES = ["progress", "pj-rules"] as const;
const SKILL_FILE = "SKILL.md";
/** D-6's single fallback dir, exported so tests can assert against it without duplicating the literal. */
export const FALLBACK_DIR = join(tmpdir(), "pi-taskflow", "skills");

type SkillName = (typeof SKILL_NAMES)[number];

export interface GeneratedSkills {
	dir: string;
	progressDir: string;
	pjRulesDir: string;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf-8").digest("hex");
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * D-6: skip when the hash matches; otherwise tmp-file + rename. §6.3: a
 * failed write removes its tmp file. Throws on failure.
 */
function writeIfChanged(targetFile: string, content: string): void {
	if (existsSync(targetFile) && sha256(readFileSync(targetFile, "utf-8")) === sha256(content)) {
		return;
	}
	mkdirSync(dirname(targetFile), { recursive: true });
	const tmpFile = `${targetFile}.tmp-${process.pid}-${Date.now()}`;
	try {
		writeFileSync(tmpFile, content, "utf-8");
		renameSync(tmpFile, targetFile);
	} catch (err) {
		try {
			rmSync(tmpFile, { force: true });
		} catch {
			// Best-effort: the write error rethrown below is the one to report.
		}
		throw err;
	}
}

/**
 * §6.3: read and render both vendored skills. A read failure is logged as one
 * and ends generation — the fallback dir cannot help an unreadable vendor.
 */
function renderSkills(vendorRoot: string, log: TaskflowLogFn): Map<SkillName, string> | undefined {
	const rendered = new Map<SkillName, string>();
	for (const name of SKILL_NAMES) {
		const sourceFile = join(vendorRoot, "skills", name, SKILL_FILE);
		try {
			rendered.set(name, expandPluginRoot(vendorRoot, readFileSync(sourceFile, "utf-8")));
		} catch (err) {
			log("error", `failed to read ${sourceFile}: ${errorMessage(err)}`);
			return undefined;
		}
	}
	return rendered;
}

/** Writes every rendered skill under targetRoot; returns the write error's message, or undefined on success. */
function writeSkills(targetRoot: string, rendered: Map<SkillName, string>): string | undefined {
	try {
		for (const [name, content] of rendered) {
			writeIfChanged(join(targetRoot, name, SKILL_FILE), content);
		}
		return undefined;
	} catch (err) {
		return errorMessage(err);
	}
}

function skillDirs(targetRoot: string): GeneratedSkills {
	return { dir: targetRoot, progressDir: join(targetRoot, "progress"), pjRulesDir: join(targetRoot, "pj-rules") };
}

/** D-6: single target dir, no per-hash subdirs; falls back to a single dir under os.tmpdir() on write failure. */
export function generateSkills(
	vendorRoot: string,
	generatedDir: string,
	log: TaskflowLogFn,
): GeneratedSkills | undefined {
	const rendered = renderSkills(vendorRoot, log);
	if (!rendered) {
		return undefined;
	}
	const primaryError = writeSkills(generatedDir, rendered);
	if (primaryError === undefined) {
		return skillDirs(generatedDir);
	}
	log(
		"warn",
		`failed to write generated skills to ${generatedDir} (${primaryError}); falling back to ${FALLBACK_DIR}`,
	);
	const fallbackError = writeSkills(FALLBACK_DIR, rendered);
	if (fallbackError === undefined) {
		return skillDirs(FALLBACK_DIR);
	}
	log("error", `failed to write generated skills to ${FALLBACK_DIR} as well (${fallbackError})`);
	return undefined;
}
