/**
 * Extension catalog + declaration selection (propagation design §3.1/§3.2,
 * decisions 5-7, 18).
 *
 * The catalog maps a declarable id (npm package.json `name`, or "local:<name>"
 * for inline extensions) to how it loads (resolved paths for the CLI route and
 * for the extensions pi-studio inherits from its main session, an inline
 * factory for the pi-studio table rows). Selection semantics (decision
 * 11): declaration omitted = the environment default set (pi-studio parity =
 * everything in the catalog; CLI = empty), declaration present = a SUBSET of
 * the catalog — ids not in the catalog are fail-visible warnings, never
 * silent drops. Self ids (decision 7) are always excluded and warn when
 * declared explicitly. Exception (decision 18, §3.10): entries flagged
 * `mandatory` are unioned in regardless of the declaration (including an
 * explicit empty list), so the resolved set is not always a strict subset.
 * The declaration this module receives may already have been completed by the
 * caller: a child whose allowlist names Claude Code's WebSearch / WebFetch gets
 * the Claude Agent SDK package id added (agent-sdk-web-v1 D9,
 * `applyWebToolsExtensionDeclaration` in `./web-tools.ts`), so "CLI = empty"
 * has that one declared-by-implication exception.
 */

import type { InlineExtensionInput } from "./services.js";
import type { WebToolsMode } from "./web-tools.js";

export interface ExtensionCatalogEntry {
	/** npm package.json name (exact match) or "local:<name>" for inline extensions. */
	id: string;
	/** Resolved extension entry paths (CLI route and pi-studio's inherited extensions: additionalExtensionPaths). */
	paths?: string[];
	/** Inline factory (pi-studio route: extensionFactories). */
	factory?: InlineExtensionInput;
	/**
	 * Host-mandated: loaded into every child regardless of the `extensions:`
	 * declaration, including an explicit `extensions: []` (decision 18,
	 * propagation design §3.10). Yields only to excludedIds (decision 7).
	 */
	mandatory?: boolean;
	/**
	 * Loaded only when an `extensions:` declaration names it: left out of the
	 * `defaultAll` set (the CLI's host-bound packages, see
	 * `buildCliChildExtensionCatalog`).
	 */
	declaredOnly?: boolean;
	/**
	 * The embedder's required position of this row in its prompt pipeline, when a child's
	 * `extensions:` declaration selects several of these rows together (pi-studio:
	 * env-preamble 1 → model-prompts 2 → workspace-sandbox 3 — their forced-prompt
	 * contributions must append in this order whatever the declaration says, otherwise a
	 * reversed declaration would append them reversed and a duplicated one would append
	 * twice). Selection deduplicates the chosen entries by id and stabilizes the entries
	 * that carry a number here into ascending order, in the slots those entries already
	 * occupy, without moving entries without one. Omitted = no constraint (CLI catalogs
	 * never set it).
	 */
	pipelineOrder?: number;
}

export type ExtensionCatalog = Map<string, ExtensionCatalogEntry>;

/**
 * Environment default extension set for dou2 children, supplied by the
 * embedder (pi-studio: include-set entries plus the extensions its main
 * session loads, defaultAll:true = parity) or built from the parent's settings
 * `packages` and local extensions (CLI: defaultAll:true, host-bound packages
 * declaredOnly).
 */
export interface ChildExtensionsConfig {
	entries: ExtensionCatalogEntry[];
	/** true = declaration omitted loads all entries; false = loads nothing. */
	defaultAll: boolean;
	/**
	 * The embedder's webTools reader for the D9 declaration (pi-studio: its VS
	 * Code setting, the same value its provider factory reads). Omitted = the
	 * config.json resolution (`readChildWebToolsMode`).
	 */
	readWebToolsMode?: (cwd: string, projectTrusted: boolean) => WebToolsMode;
}

export function buildCatalog(entries: ExtensionCatalogEntry[]): ExtensionCatalog {
	return new Map(entries.map((e) => [e.id, e]));
}

export interface SelectExtensionsOptions {
	/** True = declaration omitted loads the whole catalog (pi-studio parity); false = loads nothing (CLI). */
	defaultAll: boolean;
	/** Ids never loaded into a child (decision 7: the spawning package itself). Declared → warn. */
	excludedIds?: string[];
	warn?: (message: string) => void;
}

export interface ExtensionSelection {
	ids: string[];
	paths: string[];
	factories: InlineExtensionInput[];
	warnings: string[];
}

/**
 * Resolve a declaration against the catalog into load inputs for
 * getChildServices. All mismatches are surfaced as warnings AND logged via
 * opts.warn (fail-visible; include them in the child result surface).
 *
 * Decision 18 (propagation design §3.10): catalog entries flagged `mandatory`
 * are unioned in regardless of the declaration — including an explicit
 * `extensions: []` — ahead of the declared entries (catalog order), after
 * excludedIds has removed self-recursion ids (excluded > mandatory >
 * declared). Only the `extensions: []` override case warns; a normal
 * narrowing that happens to add a mandatory id does not (parity with
 * applyToolClamp's silent alwaysAllow). A `[]` the caller has already completed
 * with the SDK package id (see the header) is not empty here, so that case
 * does not warn either; the mandatory union itself is unchanged.
 */
export function selectExtensions(
	catalog: ExtensionCatalog,
	declared: string[] | undefined,
	opts: SelectExtensionsOptions,
): ExtensionSelection {
	const warn = opts.warn ?? ((m: string) => console.warn(`[child-session] ${m}`));
	const excluded = new Set(opts.excludedIds ?? []);
	const warnings: string[] = [];
	const push = (message: string) => {
		warnings.push(message);
		warn(message);
	};

	let chosen: ExtensionCatalogEntry[];
	if (declared === undefined) {
		chosen = opts.defaultAll ? [...catalog.values()].filter((e) => !excluded.has(e.id) && !e.declaredOnly) : [];
	} else {
		chosen = [];
		for (const id of declared) {
			if (excluded.has(id)) {
				push(`extension '${id}' cannot be loaded into its own child session — ignored`);
				continue;
			}
			const entry = catalog.get(id);
			if (!entry) {
				push(`declared extension '${id}' is not available in this environment — ignored`);
				continue;
			}
			chosen.push(entry);
		}
	}

	const chosenIds = new Set(chosen.map((e) => e.id));
	const mandatory = [...catalog.values()].filter((e) => e.mandatory === true && !excluded.has(e.id));
	const forced = mandatory.filter((e) => !chosenIds.has(e.id));
	if (forced.length > 0 && declared !== undefined && declared.length === 0) {
		push(
			`'extensions: []' cannot opt out of host-mandated extensions — loaded anyway: ${forced.map((e) => e.id).join(", ")}`,
		);
	}
	chosen = [...forced, ...chosen];

	// A declaration that names the same id twice would load the extension twice (its
	// handlers would run twice — for a prompt-contributing row, the text would be appended
	// twice). Keep the first occurrence.
	const seen = new Set<string>();
	const deduped: typeof chosen = [];
	for (const entry of chosen) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		deduped.push(entry);
	}
	// Stabilize the rows that declare a pipeline position into the embedder's required
	// relative order, in the slots they already occupy, so a reversed declaration cannot
	// reverse their prompt contributions. Entries without a position (and their order
	// among themselves) are untouched.
	const ranked = deduped
		.map((entry, index) => ({ entry, index, order: entry.pipelineOrder }))
		.filter((slot) => slot.order !== undefined);
	if (ranked.length > 1) {
		const sorted = [...ranked].sort((a, b) => a.order! - b.order!);
		for (const [i, slot] of sorted.entries()) deduped[ranked[i]!.index] = slot.entry;
	}
	chosen = deduped;

	const ids = chosen.map((e) => e.id);
	const paths = chosen.flatMap((e) => e.paths ?? []);
	const factories = chosen.flatMap((e) => (e.factory ? [e.factory] : []));
	return { ids, paths, factories, warnings };
}
