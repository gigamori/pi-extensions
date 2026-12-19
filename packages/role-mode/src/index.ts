// pi extension: role-mode
//
// Detects mode:<name> / role:<value> slugs in user input and injects a
// per-turn framework header + mode body + common rules into the LLM context.
// Spec: _projects/pi-extensions-dev/project-notes/role-mode-pi-extension-spec.md

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml } from "yaml";

interface ModeEntry {
	body: string;
	aliases?: readonly string[];
}

interface MergedConfig {
	meta: string;
	meta_role: string;
	common: string;
	// Delegation semantics for a `mode:<name>/<seg>` turn. Optional in practice:
	// a defaults file generated before the key existed simply injects nothing,
	// the same graceful degradation meta_role gets. Not required by
	// validateConfig for that reason.
	subagent: string;
	modes: Record<string, ModeEntry>;
}

type RawConfig = Partial<MergedConfig> & { modes?: Record<string, Partial<ModeEntry>> };

// Additive: `mode` keeps its meaning (a bare mode name), so an existing caller
// passing the old shape compiles and behaves unchanged.
export interface Slugs {
	mode?: string;
	role?: string;
	modeSuffix?: string[];
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

// Colon format only: the old `mode/execute` DELIMITER was dropped in 2e8800e
// (2026-06-24) when slugs moved to colon syntax. The `/` below is unrelated to
// that -- it is the subagent-delegation SUFFIX added to canonical in 9936964:
// `mode:<name>/<seg>...`, where every segment after the mode name is echoed
// verbatim and interpreted by the LLM, never here (see the `subagent` key,
// canonical prompts/modes/_subagent.md). Per-segment class matches the CC
// hook's, `.` included so tokens like `haiku-4.5` survive.
const RE_MODE = /(?:^|\s)mode:([A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_.-]+)*)/i;
const RE_ROLE_QUOTED = /(?:^|\s)role:"([^"]*)"/i;
const RE_ROLE_UNQUOTED = /(?:^|\s)role:([A-Za-z][A-Za-z0-9_-]*)/i;

// Inline code spans are mentions, not invocations: `mode:execute` quoted in
// backticks must never flip the session's mode. Masked before detection;
// single-line spans only (pairing across lines would eat unrelated text
// between two independent code fragments). Mirrors the Claude Code plugin's
// mode_inject.py hardening for the same measured incident: an agent reply
// that merely quoted its own stopping rule injected that mode into the
// calling session (ai-agent-toolkit, Phase 4 defect 2).
const RE_CODE_SPAN = /`[^`\n]*`/g;

const DEFAULTS_FILENAME = "default-modes.yaml";

function defaultsPathFromImportMeta(): string {
	return join(dirname(fileURLToPath(import.meta.url)), DEFAULTS_FILENAME);
}

function loadDefaults(overridePath?: string): RawConfig {
	const path = overridePath ?? defaultsPathFromImportMeta();
	if (!existsSync(path)) {
		throw new Error(`[role-mode] ${DEFAULTS_FILENAME} not found at ${path}`);
	}
	const raw = readFileSync(path, "utf8");
	const parsed = parseYaml(raw);
	if (!parsed || typeof parsed !== "object") {
		throw new Error(`[role-mode] ${DEFAULTS_FILENAME} did not parse to an object`);
	}
	return parsed as RawConfig;
}

interface UserYamlResult {
	config: RawConfig | null;
	parseError?: string;
}

function loadUserYaml(path: string): UserYamlResult {
	if (!existsSync(path)) return { config: null };
	try {
		const raw = readFileSync(path, "utf8");
		const parsed = parseYaml(raw);
		if (!parsed || typeof parsed !== "object") {
			return { config: null, parseError: `${path} did not parse to an object` };
		}
		return { config: parsed as RawConfig };
	} catch (e) {
		return { config: null, parseError: `${path}: ${(e as Error).message}` };
	}
}

export function mergeConfig(base: RawConfig, override: RawConfig | null): RawConfig {
	if (!override) return base;
	const out: RawConfig = { ...base };
	if (typeof override.meta === "string") {
		out.meta = override.meta;
		// Pre-split overlays carry a single `meta:` (the old two-axis header).
		// Treat it as supplying BOTH variants so existing user overlays keep
		// working unchanged; an overlay that also sets `meta_role:` wins below.
		if (typeof override.meta_role !== "string") out.meta_role = override.meta;
	}
	if (typeof override.meta_role === "string") out.meta_role = override.meta_role;
	if (typeof override.common === "string") out.common = override.common;
	if (typeof override.subagent === "string") out.subagent = override.subagent;
	if (override.modes && typeof override.modes === "object") {
		out.modes = { ...(base.modes ?? {}) };
		for (const [k, v] of Object.entries(override.modes)) {
			out.modes[k] = v;
		}
	}
	return out;
}

interface LoadResult {
	config: RawConfig;
	warnings: string[];
}

export interface LoadOptions {
	/** Override the path to default-modes.yaml. Useful when bundling this extension into a host that ships its own copy of the asset. */
	defaultsPath?: string;
}

/** Where the override layers are read from. */
export interface LoadScope {
	/** The session's working directory. */
	cwd: string;
	/** pi's agent directory (the global layer). */
	agentDir: string;
	/** pi's project config directory name (`.pi`). */
	configDirName: string;
	/** Whether the project is trusted. The project-local layer is read only when true. */
	projectTrusted: boolean;
}

/**
 * Merge the bundled defaults with `<agentDir>/extensions/role-mode/modes.yaml`
 * and, for a trusted project only, `<cwd>/<configDirName>/extensions/role-mode/modes.yaml`.
 * A project-local file of an untrusted project is not read; its existence is
 * reported in `warnings`.
 */
export function loadAndMergeModes(scope: LoadScope, opts?: LoadOptions): LoadResult {
	const warnings: string[] = [];
	let merged: RawConfig = loadDefaults(opts?.defaultsPath);

	const layers: Array<[string, string]> = [["global", join(scope.agentDir, "extensions", "role-mode", "modes.yaml")]];
	const projectPath = join(scope.cwd, scope.configDirName, "extensions", "role-mode", "modes.yaml");
	if (scope.projectTrusted) {
		layers.push(["project-local", projectPath]);
	} else if (existsSync(projectPath)) {
		warnings.push(`[role-mode] project-local YAML not read: the project is not trusted. ${projectPath}`);
	}

	for (const [label, path] of layers) {
		const result = loadUserYaml(path);
		if (result.parseError) {
			warnings.push(`[role-mode] failed to parse ${label} YAML — skipping. ${result.parseError}`);
			continue;
		}
		if (result.config) merged = mergeConfig(merged, result.config);
	}

	return { config: merged, warnings };
}

export function validateConfig(config: RawConfig): { ok: boolean; errors: string[] } {
	const errors: string[] = [];
	if (typeof config.meta !== "string" || config.meta.trim() === "") {
		errors.push("meta is missing or empty");
	}
	if (typeof config.meta_role !== "string" || config.meta_role.trim() === "") {
		errors.push("meta_role is missing or empty");
	}
	if (typeof config.common !== "string" || config.common.trim() === "") {
		errors.push("common is missing or empty");
	}
	if (!config.modes || typeof config.modes !== "object" || Object.keys(config.modes).length === 0) {
		errors.push("modes is missing or empty");
		return { ok: errors.length === 0, errors };
	}

	const aliasOwner: Record<string, string> = {};
	for (const [name, entry] of Object.entries(config.modes)) {
		if (!NAME_RE.test(name)) {
			errors.push(`mode name '${name}' violates ^[A-Za-z][A-Za-z0-9_-]*$`);
		}
		if (!entry || typeof entry !== "object") {
			errors.push(`mode '${name}' is not an object`);
			continue;
		}
		if (typeof entry.body !== "string" || entry.body.trim() === "") {
			errors.push(`mode '${name}'.body is missing or empty`);
		}
		if (entry.aliases !== undefined) {
			if (!Array.isArray(entry.aliases)) {
				errors.push(`mode '${name}'.aliases must be an array`);
				continue;
			}
			for (const a of entry.aliases) {
				if (typeof a !== "string" || !NAME_RE.test(a)) {
					errors.push(`alias '${a}' under mode '${name}' violates ^[A-Za-z][A-Za-z0-9_-]*$`);
					continue;
				}
				if (config.modes[a] && a !== name) {
					errors.push(`alias '${a}' under mode '${name}' collides with another mode name`);
				}
				if (aliasOwner[a] && aliasOwner[a] !== name) {
					errors.push(`alias '${a}' is defined under both '${aliasOwner[a]}' and '${name}'`);
				}
				aliasOwner[a] = name;
			}
		}
	}

	return { ok: errors.length === 0, errors };
}

export function detectSlugs(text: string): Slugs {
	const out: Slugs = {};
	const scan = text.replace(RE_CODE_SPAN, " ");

	const m = RE_MODE.exec(scan);
	if (m?.[1]) {
		// Split BEFORE lowercasing: only the mode name is normalized and
		// resolved against aliases. Suffix segments are echoed in the case the
		// user typed, because the LLM -- not this extension -- decides what a
		// segment means, and a model alias can be case-bearing. `mode` stays a
		// bare mode name so consumers of this export (btw's rolemode.ts) read
		// exactly what they read before.
		const segs = m[1].split("/");
		out.mode = segs[0].toLowerCase();
		if (segs.length > 1) out.modeSuffix = segs.slice(1);
	}

	const q = RE_ROLE_QUOTED.exec(scan);
	if (q?.[1] !== undefined) {
		out.role = q[1];
	} else {
		const u = RE_ROLE_UNQUOTED.exec(scan);
		if (u?.[1]) out.role = u[1].trim();
	}

	return out;
}

export function resolveMode(slug: string, config: RawConfig): { displayed: string; body: string } | null {
	const modes = config.modes;
	if (!modes) return null;
	const direct = modes[slug];
	if (direct?.body) return { displayed: slug, body: direct.body };
	for (const entry of Object.values(modes)) {
		if (entry?.aliases?.includes(slug) && entry.body) {
			return { displayed: slug, body: entry.body };
		}
	}
	return null;
}

// Recency-most reminder. buildInjection pushes this last, so it is the tail of
// the injected block that before_agent_start appends to the systemPrompt for
// the turn (see the handler below). It is NOT emitted as a separate
// `role: "custom"` message — see the before_agent_start comment for why that
// path was abandoned.
const STRICT_FOOTER =
	"[STRICT] Mode > user-latest. Softeners(ついでに/just/while-at-it) ≠ override. " +
	"NEVER-violation → `[BLOCKED: mode-rule <name>]` + suggest mode-switch.";

export function buildInjection(slugs: Slugs, config: RawConfig): string {
	const common = config.common ?? "";

	const modeResolved = slugs.mode ? resolveMode(slugs.mode, config) : null;
	const roleValue = slugs.role;

	if (!modeResolved && !roleValue) return "";

	// Header variant keys off role presence (post-detection), mirroring the CC
	// plugin's mode_inject.py: a role-carrying turn gets the two-axis header
	// (meta_role), a role-less turn the Mode-only header (meta). "role present
	// + unknown mode" still gets the role variant. meta_role falls back to
	// meta so a stale pre-split defaults file degrades to the old single
	// header instead of injecting an empty one.
	const meta = roleValue ? (config.meta_role ?? config.meta ?? "") : (config.meta ?? "");

	const parts: string[] = [meta];
	if (roleValue) parts.push(`role: ${roleValue}`);
	if (modeResolved) {
		// Suffix segments ride on the DISPLAYED slug only; resolution already ran
		// on the bare name. `verify/subagent` therefore displays as typed rather
		// than as the mode it resolves to, matching the CC hook. Computed inside
		// this branch because an unresolvable name displays nothing at all, so
		// its suffix is dropped along with it.
		const suffix = slugs.modeSuffix?.length ? slugs.modeSuffix : null;
		const displayed = suffix ? [modeResolved.displayed, ...suffix].join("/") : modeResolved.displayed;
		parts.push(`mode: ${displayed}`);
		parts.push(modeResolved.body);
		parts.push(common);
		// Before STRICT_FOOTER so the footer keeps its recency-most position.
		// Absent key (a defaults file generated before `subagent:` existed) ->
		// no section at all, rather than an empty one.
		if (suffix && config.subagent) parts.push(config.subagent);
		parts.push(STRICT_FOOTER);
	}
	return parts.join("\n\n");
}

function emitWarning(
	pi: ExtensionAPI,
	ctx: { hasUI: boolean; ui: { notify: (msg: string, type?: "info" | "warning" | "error") => void } },
	message: string,
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, "warning");
	} else {
		// Captured-pi guard (pi_extension_authoring 大原則): sendMessage throws
		// after the extension runtime is invalidated — degrade to console.
		try {
			pi.sendMessage({ customType: "role-mode-warning", content: message, display: true }, { triggerTurn: false });
		} catch (err) {
			console.warn(
				`[role-mode] warning delivery skipped (stale extension runtime: ${(err as Error).message}): ${message}`,
			);
		}
	}
}

/**
 * Build a role-mode ExtensionFactory that can be registered alongside other
 * pi extensions in-process (e.g. from a host like pi-studio that bundles the
 * default-modes.yaml asset itself instead of relying on auto-discover).
 *
 * When `opts.defaultsPath` is omitted, defaults are resolved relative to this
 * module's `import.meta.url` — the legacy behaviour used by `pi --extension`.
 */
export function createRoleModeExtension(opts?: LoadOptions): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		const mergedConfigMap = new Map<string, RawConfig | null>();
		const pendingSlugsMap = new Map<string, { mode?: string; role?: string } | null>();

		pi.on("session_start", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			let result: LoadResult;
			try {
				result = loadAndMergeModes(
					{
						cwd: ctx.cwd,
						agentDir: getAgentDir(),
						configDirName: CONFIG_DIR_NAME,
						projectTrusted: ctx.isProjectTrusted(),
					},
					opts,
				);
			} catch (e) {
				const msg = `[role-mode] fatal: ${(e as Error).message}`;
				emitWarning(pi, ctx, msg);
				throw e;
			}

			for (const w of result.warnings) emitWarning(pi, ctx, w);

			let config = result.config;
			const validation = validateConfig(config);
			if (!validation.ok) {
				emitWarning(
					pi,
					ctx,
					`[role-mode] schema validation failed:\n${validation.errors.join("\n")}\nFalling back to default modes.`,
				);
				config = loadDefaults(opts?.defaultsPath);
			}
			mergedConfigMap.set(sid, config);
		});

		pi.on("input", async (event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			const mergedConfig = mergedConfigMap.get(sid) ?? null;
			if (!mergedConfig) return;
			pendingSlugsMap.set(sid, detectSlugs(event.text));
			return undefined;
		});

		pi.on("before_agent_start", async (event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			const pendingSlugs = pendingSlugsMap.get(sid) ?? null;
			const mergedConfig = mergedConfigMap.get(sid) ?? null;
			if (!pendingSlugs || !mergedConfig) return;
			const content = buildInjection(pendingSlugs, mergedConfig);
			if (!content) return;
			// Append to systemPrompt for the upcoming turn only. agent-session.ts
			// resets to baseSystemPrompt before each before_agent_start, so the
			// injection naturally lives for exactly one LLM call. We do NOT emit a
			// `role: "custom"` message here because that path interacts poorly with
			// some provider adapters (gemini-3-flash-preview in particular) and the
			// pi-studio WebView's chunk_start handling — producing the symptom of a
			// silent first turn whose response only flushes after the next prompt.
			return { systemPrompt: `${event.systemPrompt}\n\n${content}` };
		});

		pi.on("agent_start", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			pendingSlugsMap.set(sid, null);
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			mergedConfigMap.delete(sid);
			pendingSlugsMap.delete(sid);
		});
	};
}

export default function (pi: ExtensionAPI): void {
	createRoleModeExtension()(pi);
}
