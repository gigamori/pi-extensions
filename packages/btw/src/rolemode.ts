/**
 * btw role-mode integration (§7) — applied only when the /btw arguments
 * themselves carry an explicit `mode:` / `role:` slug. Ambient / history-based
 * inheritance is intentionally NOT done (role-mode injects per-turn and never
 * persists a message, so the session branch carries no role-mode trace — see
 * spec §7 A).
 *
 * Detection and injection are delegated to the authoritative `@gigamori/pi-role-mode`
 * exports (detectSlugs / loadAndMergeModes / buildInjection); role-mode is left
 * unmodified (R1).
 */

import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { buildInjection, detectSlugs, loadAndMergeModes } from "@gigamori/pi-role-mode";

export interface BtwSlugs {
	mode?: string;
	role?: string;
}

// Verbatim copies of @gigamori/pi-role-mode's RE_MODE / RE_ROLE_QUOTED /
// RE_ROLE_UNQUOTED. detectSlugs() above is the authority for DETECTION; these
// are used only to STRIP the matched slug tokens out of the question so they
// are not sent to the LLM. Keeping them byte-identical to the source guarantees
// strip ranges line up with what detectSlugs() reported -- when RE_MODE grew
// the `mode:<name>/<seg>` delegation suffix, a stale copy here stripped only
// `mode:survey` and left `/subagent` sitting in the question text.
const RE_MODE = /(?:^|\s)mode:([A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_.-]+)*)/i;
const RE_ROLE_QUOTED = /(?:^|\s)role:"([^"]*)"/i;
const RE_ROLE_UNQUOTED = /(?:^|\s)role:([A-Za-z][A-Za-z0-9_-]*)/i;

/**
 * Detect explicit mode/role slugs in the raw /btw args (§7 B) and return the
 * question with those slug tokens removed. Quoted role is stripped before the
 * unquoted form so a `role:"a b"` value is not partially matched.
 */
export function detectAndStripSlugs(args: string): { slugs: BtwSlugs; question: string } {
	const slugs = detectSlugs(args);
	const question = args
		.replace(RE_ROLE_QUOTED, " ")
		.replace(RE_ROLE_UNQUOTED, " ")
		.replace(RE_MODE, " ")
		.replace(/\s+/g, " ")
		.trim();
	return { slugs, question };
}

/** Result of buildSlugInjection: the injection text plus an optional load-error. */
export interface SlugInjectionResult {
	/** Role-mode injection text, or "" when no slug is present OR defaults failed to load. */
	injection: string;
	/**
	 * Set only when a slug WAS present but the mode/role defaults could not be
	 * loaded. Distinguishes a genuine no-slug "" from a degraded-load "" so the
	 * caller can warn (theme5 (d)). Undefined on the normal no-slug and success paths.
	 */
	loadError?: string;
}

/**
 * Build the per-question role-mode injection string (§7 C). Returns injection ""
 * when no slug is present. The returned text is the SAME role-mode prepends on a
 * normal turn (meta + optional `role:` line + mode body + common + STRICT
 * footer); the caller appends it to the child session's system prompt for this
 * one side question. None of it is appended to the parent session, so it
 * applies to this one question only. `projectTrusted` decides, as in role-mode,
 * whether the project-local `modes.yaml` under `cwd` is read.
 */
export function buildSlugInjection(
	slugs: BtwSlugs,
	cwd: string,
	projectTrusted: boolean,
	defaultsPath?: string,
): SlugInjectionResult {
	if (!slugs.mode && !slugs.role) return { injection: "" };
	try {
		// defaultsPath lets a bundling host (e.g. pi-studio's rolldown bundle, where
		// role-mode's import.meta.url cannot locate default-modes.yaml) point at the
		// shipped copy. Omitted → role-mode resolves it relative to its own module.
		const { config } = loadAndMergeModes(
			{ cwd, agentDir: getAgentDir(), configDirName: CONFIG_DIR_NAME, projectTrusted },
			defaultsPath ? { defaultsPath } : undefined,
		);
		return { injection: buildInjection(slugs, config) };
	} catch (e) {
		// Defaults unavailable (e.g. bundled host without a valid defaultsPath):
		// degrade to plain Q&A rather than failing the whole side question, but
		// report the failure so the caller can warn instead of silently dropping
		// the mode/role the user explicitly asked for (theme5 (d)).
		return { injection: "", loadError: e instanceof Error ? e.message : String(e) };
	}
}
