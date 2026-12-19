/**
 * Model resolution for dou2 child sessions (design M1-M3).
 *
 * Single implementation replacing the three per-package copies
 * (subagent models.ts / skill-fork resolveForkModel / taskflow
 * resolveRouterModel). Semantics follow the skill-fork variant (M1):
 * bracketed variant suffixes are stripped before version comparison and
 * an exact version tie is broken by the shorter id, so a base model
 * deterministically outranks its context-window variants (e.g.
 * "claude-opus-4-8" over "claude-opus-4-8[1m]") regardless of
 * registration order.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ModelRegistry, SessionEntry } from "@earendil-works/pi-coding-agent";

/** A model reference: bare id/alias, optionally qualified by provider (M2). */
export interface ModelSpec {
	model?: string;
	provider?: string;
}

/** One host-configured explicit model entry. Structured on purpose: ids may
 * contain slashes (e.g. groq's bridged "openai/gpt-oss-120b"), so a flat
 * "provider/id" string would make splitting ambiguous. */
export interface ExplicitModelRef {
	/** Required, non-empty model id/spec; v2 authorization matches the literal id case-sensitively. */
	model: string;
	/** Optional provider; when omitted the entry matches by id only. */
	provider?: string;
}

/** Host-authorized explicit per-call model channel. "registry" exposes every
 * runnable model of the child registry at call time; "list" exposes exactly
 * the named entries. A channel is configured by the host — when omitted the
 * whole feature is off. */
export type ExplicitModelChannel = { source: "registry" } | { source: "list"; models: ExplicitModelRef[] };

export interface ExplicitPaletteInput {
	channel: ExplicitModelChannel;
	registry: Pick<ModelRegistry, "getAvailable" | "find">;
	/** S1 predicate — callers pass (m) => isModelRunnable(m, runtime, hasApiProvider)
	 * (runnable.ts), the same check as their warning, so this module stays
	 * independent of pi-ai/compat. */
	isRunnable: (model: Model<any>) => boolean;
	warn?: (message: string) => void;
}

function renderExplicitModelRef(ref: ExplicitModelRef): string {
	return ref.provider === undefined ? ref.model : `${ref.provider}/${ref.model}`;
}

/**
 * Build the call-time model palette behind the explicit `model` argument.
 *
 * "registry" takes the runtime snapshot (getAvailable copies) filtered by the
 * S1 predicate. "list" retains historical model-spec resolution (including
 * alias/prefix expansion), but never crosses an explicitly named provider.
 * This compatibility helper is not an exact-identity authorization palette;
 * v2 authorization instead filters literal entries in the available snapshot.
 * Entries that cannot resolve or fail the predicate are warned and dropped.
 * An empty result is not an error here — resolution reports it as a no-match.
 */
export function buildExplicitModelPalette(input: ExplicitPaletteInput): Model<any>[] {
	if (input.channel.source === "registry") {
		return input.registry.getAvailable().filter((model) => input.isRunnable(model));
	}
	const palette: Model<any>[] = [];
	for (const ref of input.channel.models) {
		const resolved = resolveModelSpecStrict(ref, input.registry);
		if (!resolved) {
			input.warn?.(
				`explicit model '${renderExplicitModelRef(ref)}' did not resolve against the child model registry — entry ignored`,
			);
			continue;
		}
		if (!input.isRunnable(resolved)) {
			input.warn?.(
				`explicit model '${renderExplicitModelRef(ref)}' has no runnable API provider in this environment — entry ignored`,
			);
			continue;
		}
		palette.push(resolved);
	}
	return palette;
}

export type ExplicitModelResolution =
	| { status: "resolved"; model: Model<any> }
	| { status: "ambiguous"; candidates: Array<{ provider: string; id: string }> }
	| { status: "none" };

/** A family remainder must be empty or digits/separators only; a letter means
 * a genuinely different model behind the same prefix. */
const EXPLICIT_FAMILY_REMAINDER = /^[-_.0-9]*$/;

function explicitCandidates(models: Model<any>[]): Array<{ provider: string; id: string }> {
	return models.map((model) => ({ provider: model.provider, id: model.id }));
}

function longestCommonPrefix(values: string[]): string {
	if (values.length === 0) return "";
	let prefix = values[0]!;
	for (const value of values) {
		let end = 0;
		while (end < prefix.length && end < value.length && prefix[end] === value[end]) end++;
		prefix = prefix.slice(0, end);
		if (prefix === "") return "";
	}
	return prefix;
}

/**
 * Resolve one explicit `model` argument against the palette. The input is one
 * verbatim string: never split, case-sensitive, aliases not applied. Tiers:
 * exact id (slash-included ids land here) → exact "provider/id" composite →
 * composite-prefix candidates → pure-id-prefix candidates. A candidate set of
 * two or more resolves only within one provider and only when every
 * bracket-stripped remainder after the common prefix is version-like
 * (pickLatestByVersion, original ids); anything else is ambiguous.
 */
export function resolveExplicitModel(input: string, palette: Model<any>[]): ExplicitModelResolution {
	const text = input.trim();
	if (text === "") return { status: "none" };

	const exactId = palette.filter((model) => model.id === text);
	if (exactId.length === 1) return { status: "resolved", model: exactId[0]! };
	if (exactId.length > 1) return { status: "ambiguous", candidates: explicitCandidates(exactId) };

	const compositeExact = palette.filter((model) => `${model.provider}/${model.id}` === text);
	if (compositeExact.length === 1) return { status: "resolved", model: compositeExact[0]! };
	if (compositeExact.length > 1) return { status: "ambiguous", candidates: explicitCandidates(compositeExact) };

	const compositePrefix = palette.filter((model) => `${model.provider}/${model.id}`.startsWith(text));
	const matches = compositePrefix.length > 0 ? compositePrefix : palette.filter((model) => model.id.startsWith(text));
	if (matches.length === 0) return { status: "none" };
	if (matches.length === 1) return { status: "resolved", model: matches[0]! };

	if (new Set(matches.map((model) => model.provider)).size > 1) {
		return { status: "ambiguous", candidates: explicitCandidates(matches) };
	}
	const bases = matches.map((model) => model.id.replace(/\[[^\]]*\]/g, ""));
	const common = longestCommonPrefix(bases);
	const sameFamily = bases.every((base) => EXPLICIT_FAMILY_REMAINDER.test(base.slice(common.length)));
	if (!sameFamily) return { status: "ambiguous", candidates: explicitCandidates(matches) };
	return { status: "resolved", model: pickLatestByVersion(matches)! };
}

/** The palette listing in a no-match error is capped so the message stays
 * relayable; the hidden remainder is reported as a count. */
const EXPLICIT_ERROR_LIST_CAP = 20;

/**
 * Render the error surface for a failed explicit resolution: the verbatim
 * input plus the candidate list (ambiguous) or the whole palette (no match,
 * capped). This is the LLM's self-correction path and works headless.
 */
export function formatExplicitModelError(
	input: string,
	resolution: ExplicitModelResolution,
	palette: Model<any>[],
): string {
	const text = input.trim();
	if (resolution.status === "ambiguous") {
		const candidates = resolution.candidates.map((candidate) => `${candidate.provider}/${candidate.id}`).join(", ");
		return `Explicit model '${text}' is ambiguous. Matching models: ${candidates}. Pass the full provider-qualified id (provider/id) to disambiguate.`;
	}
	if (palette.length === 0) {
		return `Explicit model '${text}' matched no model: the configured explicit model channel resolved to an empty palette.`;
	}
	const shown = palette.slice(0, EXPLICIT_ERROR_LIST_CAP).map((model) => `${model.provider}/${model.id}`);
	const hidden = palette.length - shown.length;
	const list = `${shown.join(", ")}${hidden > 0 ? ` — and ${hidden} more` : ""}`;
	return `Explicit model '${text}' matched no model. Available models: ${list}.`;
}

// Short alias → family prefix (M3: single copy).
// pickLatestByVersion selects the latest registered version across generations.
const MODEL_ALIASES: Record<string, string> = {
	sonnet: "claude-sonnet-",
	opus: "claude-opus-",
	haiku: "claude-haiku-",
};

export interface DelegationModelMatch {
	state: "resolved" | "ambiguous" | "unavailable";
	model?: Model<any>;
	grounds?: "exact" | "alias" | "prefix" | "series";
	candidates: Array<{ provider: string; model: string }>;
}

/** The v2 resolver adds only the published generation aliases; legacy explicit calls stay verbatim. */
export function resolveDelegationModel(input: string, palette: Model<any>[]): DelegationModelMatch {
	const text = input.trim();
	const exactIds = palette.filter((model) => model.id === text);
	const exact = exactIds.length > 0 ? exactIds : palette.filter((model) => `${model.provider}/${model.id}` === text);
	const alias = exact.length === 0 ? MODEL_ALIASES[text] : undefined;
	const query = alias ?? text;
	const composites = palette.filter((model) => `${model.provider}/${model.id}`.startsWith(query));
	const candidates =
		exact.length > 0
			? exact
			: composites.length > 0
				? composites
				: palette.filter((model) => model.id.startsWith(query));
	const resolution = resolveExplicitModel(query, palette);
	return {
		state: resolution.status === "none" ? "unavailable" : resolution.status,
		...(resolution.status === "resolved"
			? {
					model: resolution.model,
					grounds: alias ? "alias" : exact.length ? "exact" : candidates.length > 1 ? "series" : "prefix",
				}
			: {}),
		candidates: candidates.map((model) => ({ provider: model.provider, model: model.id })),
	};
}

// Numeric version components of a model id. Bracketed variant suffixes are
// stripped first: the "[1m]" long-context marker in "claude-opus-4-8[1m]"
// would otherwise contribute a digit that inflates the variant above the base.
function versionParts(id: string): number[] {
	return (
		id
			.replace(/\[[^\]]*\]/g, "")
			.match(/\d+/g)
			?.map(Number) ?? []
	);
}

/**
 * Pick the model with the highest numeric version among prefix matches.
 * Registries preserve registration order (oldest first), so a plain
 * startsWith().find() would return outdated entries. On an exact version tie
 * the shorter id wins (base model over bracketed variants).
 */
export function pickLatestByVersion<T extends { id: string }>(models: T[]): T | undefined {
	if (models.length === 0) return undefined;
	if (models.length === 1) return models[0];
	return models.reduce((best, current) => {
		const a = versionParts(best.id);
		const b = versionParts(current.id);
		for (let i = 0; i < Math.max(a.length, b.length); i++) {
			const diff = (b[i] ?? 0) - (a[i] ?? 0);
			if (diff !== 0) return diff > 0 ? current : best;
		}
		return current.id.length < best.id.length ? current : best;
	});
}

/**
 * Resolve one model spec against a registry: provider-qualified find (when a
 * provider is given, covering the taskflow router config shape) → verbatim
 * exact id → alias → exact id → latest-by-version among prefix matches.
 * Returns undefined when absent or unresolvable, letting the caller cascade.
 */
export function resolveModelSpec(
	spec: ModelSpec | string | undefined,
	modelRegistry: ModelRegistry,
): Model<any> | undefined {
	if (!spec) return undefined;
	const { model, provider } = typeof spec === "string" ? { model: spec, provider: undefined } : spec;
	if (!model) return undefined;
	if (provider) {
		const found = modelRegistry.find(provider, model);
		if (found) return found;
	}
	const available = modelRegistry.getAvailable();
	const verbatim = available.find((m) => m.id === model);
	if (verbatim) return verbatim;
	const canonical = MODEL_ALIASES[model.toLowerCase()] ?? model;
	const exact = available.find((m) => m.id === canonical);
	if (exact) return exact;
	return pickLatestByVersion(available.filter((m) => m.id.startsWith(canonical)));
}

/**
 * Resolve a model spec without allowing a provider-qualified value to match a
 * different provider. Profile routing uses this stricter contract; existing
 * frontmatter consumers retain resolveModelSpec's compatibility fallback.
 */
export function resolveModelSpecStrict(
	spec: ModelSpec | string | undefined,
	modelRegistry: Pick<ModelRegistry, "getAvailable" | "find">,
): Model<any> | undefined {
	if (!spec) return undefined;
	const { model, provider } = typeof spec === "string" ? { model: spec, provider: undefined } : spec;
	if (!model) return undefined;
	if (provider) {
		const found = modelRegistry.find(provider, model);
		if (found) return found;
	}
	const available = modelRegistry
		.getAvailable()
		.filter((candidate) => provider === undefined || candidate.provider === provider);
	const verbatim = available.find((candidate) => candidate.id === model);
	if (verbatim) return verbatim;
	const canonical = MODEL_ALIASES[model.toLowerCase()] ?? model;
	const exact = available.find((candidate) => candidate.id === canonical);
	if (exact) return exact;
	return pickLatestByVersion(available.filter((candidate) => candidate.id.startsWith(canonical)));
}

export interface CascadeResult {
	model: Model<any> | undefined;
	/** true when none of the specs resolved and the fallback was used (S1 warn seam). */
	usedFallback: boolean;
}

/**
 * Resolve the first resolvable spec in the cascade (resolution-level cascade,
 * skill-fork B1: a present-but-unresolvable spec does not skip later specs).
 */
export function resolveModelCascade(
	specs: Array<ModelSpec | string | undefined>,
	modelRegistry: ModelRegistry,
	fallback: Model<any> | undefined,
): CascadeResult {
	for (const spec of specs) {
		const model = resolveModelSpec(spec, modelRegistry);
		if (model) return { model, usedFallback: false };
	}
	return { model: fallback, usedFallback: true };
}

/**
 * pi's api id for a virtual catalog entry (`VIRTUAL_MODEL_API` in pi's
 * core/virtual-models.ts). pi-coding-agent does not export it and the
 * extension-facing ModelRegistry has no `getPhysicalModel`, so the id is named
 * here; test/inherited-model.test.ts pins it against a real ModelRuntime.
 */
const PI_VIRTUAL_MODEL_API = "pi-virtual";

function isVirtualApi(api: string | undefined): boolean {
	return api === PI_VIRTUAL_MODEL_API;
}

export interface InheritedModel {
	/** The model the child runs: `model` itself, or the replacement when `replaced` is set. */
	model: Model<any> | undefined;
	/** Set only when a virtual model was replaced by a physical one. */
	replaced?: { from: Model<any>; to: Model<any> };
	/** One line for the caller's per-run warning channel; present exactly when `replaced` is. */
	warning?: string;
}

/**
 * The physical model of the latest successful assistant response on a session
 * branch, looked up in the host registry. Failed, aborted and failed-routing
 * responses are skipped (as pi's own latest-response rule does); a response whose
 * model the registry no longer lists yields undefined rather than an older model.
 */
function findLatestPhysicalModel(
	branch: readonly SessionEntry[],
	hostRegistry: Pick<ModelRegistry, "find">,
): Model<any> | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		if (message.stopReason === "error" || message.stopReason === "aborted" || isVirtualApi(message.api)) continue;
		const found = hostRegistry.find(message.provider, message.model);
		return found && !isVirtualApi(found.api) ? found : undefined;
	}
	return undefined;
}

/**
 * Replace a virtual model with the physical model that last answered in the host
 * session. A child session has its own ModelRuntime, which holds no virtual model
 * unless a declared extension registers it, and a request for an unregistered
 * virtual model fails. The child therefore runs on the physical model without the
 * router's per-request choice. A physical or undefined model, or a virtual model
 * with no successful response to take over, is returned unchanged (and `getBranch`
 * is not called for a model that is not virtual).
 */
export function resolveInheritedModel(
	model: Model<any> | undefined,
	hostRegistry: Pick<ModelRegistry, "find">,
	getBranch: () => readonly SessionEntry[],
): InheritedModel {
	if (!model || !isVirtualApi(model.api)) return { model };
	const physical = findLatestPhysicalModel(getBranch(), hostRegistry);
	if (!physical) return { model };
	return {
		model: physical,
		replaced: { from: model, to: physical },
		warning: `virtual model '${model.provider}/${model.id}' cannot be routed in a child session — running on '${physical.provider}/${physical.id}', the last physical model that answered`,
	};
}
