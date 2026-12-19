/**
 * CLI extension catalog (propagation design §3.2, decision 2): the closed set
 * of extensions installed via settings `packages`, resolved through the
 * SettingsManager / PackageManager public lane and keyed by npm package.json
 * `name` (exact match, decision 1). A declared name that is not installed is
 * intentionally NOT fetched (onMissing = "skip"): the declaration is a
 * portable request; availability is decided by the environment.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DefaultPackageManager, getAgentDir, type SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionCatalogEntry } from "./catalog.js";
import { createChildSettingsManager } from "./host-policy.js";

/**
 * Nearest package.json `name` walking upward from an extension entry path.
 * Handles both resolved shapes (package dir / entry file inside dist): no
 * bundled package ships a nested dist/package.json (Step-0 verify item 4).
 */
export function readNearestPackageName(fromPath: string): string | undefined {
	let current = fromPath;
	for (;;) {
		try {
			const raw = readFileSync(join(current, "package.json"), "utf-8");
			const name = (JSON.parse(raw) as { name?: unknown }).name;
			if (typeof name === "string" && name.length > 0) return name;
		} catch {
			/* keep walking */
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Build the CLI catalog from settings `packages` (global + project). Only
 * enabled, package-origin extension entries participate; `-e` ad-hoc and
 * top-level local extensions are not declarable (decision 4).
 */
export async function buildCliExtensionCatalog(
	cwd: string,
	agentDir: string = getAgentDir(),
): Promise<ExtensionCatalogEntry[]> {
	const settingsManager = createChildSettingsManager(cwd, agentDir);
	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	const resolved = await packageManager.resolve(async () => "skip");

	const byName = new Map<string, string[]>();
	for (const ext of resolved.extensions) {
		if (!ext.enabled || ext.metadata.origin !== "package") continue;
		const name = readNearestPackageName(ext.path);
		if (!name) continue;
		const paths = byName.get(name);
		if (paths) paths.push(ext.path);
		else byName.set(name, [ext.path]);
	}
	return [...byName.entries()].map(([id, paths]) => ({ id, paths }));
}

export interface InheritedExtensionEntriesOptions {
	cwd: string;
	agentDir?: string;
	/**
	 * The parent session's settings. Pass the one the parent loads with: its
	 * project-trust value decides which project-scope packages are resolved.
	 */
	settingsManager?: SettingsManager;
}

function localExtensionId(path: string): string {
	const stem = basename(path).replace(/\.[cm]?[jt]s$/, "");
	return `local:${stem === "index" ? basename(dirname(path)) : stem}`;
}

/**
 * Name of the package whose package.json declares `entry` in `pi.extensions`.
 * Walks up from the entry and judges by the first package.json that has a name
 * (a nameless one, such as `dist/package.json`, is skipped); it does not go
 * further up when that package does not declare the entry. A malformed
 * `pi.extensions` counts as declaring nothing. A leading byte order mark is
 * ignored, as pi does when it reads the manifest.
 */
function readDeclaringPackageName(entry: string): string | undefined {
	const target = resolve(entry);
	let dir = dirname(target);
	for (;;) {
		let manifest: unknown;
		try {
			manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8").replace(/^\uFEFF/, ""));
		} catch {
			manifest = undefined;
		}
		if (typeof manifest === "object" && manifest !== null) {
			const { name, pi } = manifest as { name?: unknown; pi?: unknown };
			if (typeof name === "string" && name.length > 0) {
				const declared =
					typeof pi === "object" && pi !== null ? (pi as { extensions?: unknown }).extensions : undefined;
				const declares =
					Array.isArray(declared) &&
					declared.some((item) => typeof item === "string" && resolve(dir, item) === target);
				return declares ? name : undefined;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * Child catalog entries for the extensions the PARENT loads from outside the
 * host's own table: settings `packages` and top-level local extensions. A
 * settings `packages` extension is keyed by the `name` of its nearest
 * package.json, else `local:<name>`. A top-level extension is keyed by the
 * `name` of the package that declares it in `pi.extensions`, else
 * `local:<name>`. pi's own `builtin:` extensions are left out. Unlike the CLI
 * catalog this is meant for hosts that hand children the parent's set
 * (inheritance) rather than a declaration-only one; the host decides which ids
 * to keep.
 */
export async function buildInheritedExtensionEntries(
	options: InheritedExtensionEntriesOptions,
): Promise<ExtensionCatalogEntry[]> {
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = options.settingsManager ?? createChildSettingsManager(options.cwd, agentDir);
	const packageManager = new DefaultPackageManager({ cwd: options.cwd, agentDir, settingsManager });
	const resolved = await packageManager.resolve(async () => "skip");

	const byId = new Map<string, string[]>();
	for (const ext of resolved.extensions) {
		if (!ext.enabled || ext.metadata.source === "builtin" || ext.path.startsWith("builtin:")) continue;
		const id =
			ext.metadata.origin === "package"
				? (readNearestPackageName(ext.path) ?? localExtensionId(ext.path))
				: (readDeclaringPackageName(ext.path) ?? localExtensionId(ext.path));
		const paths = byId.get(id);
		if (paths) paths.push(ext.path);
		else byId.set(id, [ext.path]);
	}
	return [...byId.entries()].map(([id, paths]) => ({ id, paths }));
}

/**
 * Packages a CLI child gets only by declaring them: the spawner itself and
 * UI-bound or host-bound extensions, which pi-studio does not hand its children
 * either, plus the Claude Agent SDK. The Claude provider still
 * reaches a child through `syncHostProviders`; the SDK's Web tools need the
 * package loaded (declared, or added for a `WebSearch` / `WebFetch` allowlist).
 * pi-studio hands the SDK to every child by default.
 */
export const CLI_CHILD_DECLARED_ONLY_IDS: readonly string[] = [
	"@gigamori/pi-subagent",
	// The package was removed, but a copy a user installed earlier can still be in settings
	// `packages`. Keeping its id here keeps that copy out of a CLI child's default set, as before.
	"@gigamori/pi-mcp",
	"@gigamori/pi-todolist",
	"@gigamori/pi-btw",
	"@gigamori/pi-claude-agent-sdk",
];

/**
 * Entries a CLI child loads in place of the one its parent loads, relative to
 * the package root. taskflow's registers its child-ledger mode, the mode
 * pi-studio gives its children: the parent's full instance would run the
 * per-turn router, progress capture and the Stop block inside the child.
 */
const CLI_CHILD_ENTRIES: Readonly<Record<string, string>> = {
	"@gigamori/pi-taskflow": "dist/child.js",
};

/** Directory of the nearest package.json named `name`, walking upward from `fromPath`. */
function findPackageDir(fromPath: string, name: string): string | undefined {
	let current = fromPath;
	for (;;) {
		try {
			const raw = readFileSync(join(current, "package.json"), "utf-8").replace(/^\uFEFF/, "");
			if ((JSON.parse(raw) as { name?: unknown }).name === name) return current;
		} catch {
			/* keep walking */
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * `entry` with its `CLI_CHILD_ENTRIES` entry in place of its paths. When that
 * file is missing (an install older than the entry), the package is left to a
 * declaration so a child does not get the parent's instance by default; a
 * child that declares it gets the parent's entry unchanged.
 */
function withCliChildEntry(entry: ExtensionCatalogEntry): ExtensionCatalogEntry {
	const relative = CLI_CHILD_ENTRIES[entry.id];
	if (relative === undefined) return entry;
	const first = entry.paths?.[0];
	const dir = first === undefined ? undefined : findPackageDir(first, entry.id);
	const childEntry = dir === undefined ? undefined : join(dir, relative);
	return childEntry !== undefined && existsSync(childEntry)
		? { ...entry, paths: [childEntry] }
		: { ...entry, declaredOnly: true };
}

export interface CliChildExtensionCatalogOptions {
	cwd: string;
	agentDir?: string;
	/** The parent's trust: an untrusted project's packages are not resolved. */
	projectTrusted: boolean;
}

/**
 * CLI child catalog (decision 22 extended to the CLI): the parent's settings
 * `packages` and top-level local extensions, resolved with the parent's trust,
 * for `defaultAll: true`. `CLI_CHILD_DECLARED_ONLY_IDS` stay declarable but
 * are left out of the default set, including a top-level copy of one of those
 * packages (keyed by its package name). A package in `CLI_CHILD_ENTRIES` gets
 * its child entry instead of the parent's. `-e` extensions are not in settings
 * and are not inherited.
 */
export async function buildCliChildExtensionCatalog(
	options: CliChildExtensionCatalogOptions,
): Promise<ExtensionCatalogEntry[]> {
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = createChildSettingsManager(options.cwd, agentDir, {
		projectTrusted: options.projectTrusted,
	});
	const entries = await buildInheritedExtensionEntries({ cwd: options.cwd, agentDir, settingsManager });
	const declaredOnly = new Set(CLI_CHILD_DECLARED_ONLY_IDS);
	return entries.map((entry) =>
		declaredOnly.has(entry.id) ? { ...entry, declaredOnly: true } : withCliChildEntry(entry),
	);
}
