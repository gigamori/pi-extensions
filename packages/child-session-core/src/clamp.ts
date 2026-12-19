/**
 * Tool clamp (design §3.4 of the propagation doc; single #20-案B implementation).
 *
 * Semantics (decisions 10 + 17, Claude Code parity):
 *   resolved = (allowedTools ?? all registry tools) − disallowedTools
 * `allowedTools` UNDEFINED (key absent / null) means "inherit every active
 * tool"; an EXPLICIT EMPTY list means "allow nothing" (decision 17: absent =
 * default, empty enumeration = empty set). An empty denylist is equivalent to
 * no denylist (subtracting nothing). Names are resolved against the CHILD
 * session registry (extension tools included); unresolved names are warned,
 * never silently dropped.
 *
 * Two things ride on top of that name math in `applyToolClamp`:
 *   - The "inherit every tool" base (no allowlist: inheritAll, or a denylist
 *     alone) holds only tools the child can call: exposure unset, `direct` or
 *     `model-only`, the same set pi declares to the model on registration.
 *     `codemode` / `deferred` tools are callable only through codemode or
 *     tool_search, which a child does not have, and `hidden` tools are not
 *     callable at all. An explicit allowlist is not narrowed: a name it lists
 *     stays active.
 *   - A child whose clamp resolved a declaration is recorded by its
 *     `sessionManager`, so a host extension running inside that child can ask
 *     `isToolDeclaredChild(ctx.sessionManager)`.
 */

import { getChildHostPolicy } from "./host-policy.js";

export interface ToolClampOptions {
	/** Explicit allowlist (frontmatter tools: / allowed-tools:). Undefined = inherit all; [] = allow nothing (decision 17). */
	allowedTools?: string[];
	/** Denylist (frontmatter disallowedTools: / disallowed-tools:), applied after the allowlist. [] ≡ undefined. */
	disallowedTools?: string[];
	/** Names always kept (e.g. the nested subagent tool injected by the consumer). Still subject to the denylist. */
	alwaysAllow?: string[];
	/**
	 * When no allow/deny is declared, explicitly activate EVERY registry tool
	 * (∪ alwaysAllow) instead of leaving the construction default. Required for
	 * dou2 children: session construction with `tools` omitted activates only
	 * read/bash/edit/write (+ all extension tools), so "inherit all"
	 * (decision 10) must be realized by activating the full getAllTools() set.
	 * "Every" means every tool a child can call (see the file header).
	 */
	inheritAll?: boolean;
	warn?: (message: string) => void;
}

export interface ToolClampResult {
	/** Final active tool names (undefined = no clamp applied). */
	resolved: string[] | undefined;
	/** Declared names that did not resolve against the registry. */
	unresolved: string[];
}

/**
 * Pure name math, separated for unit testing. `inheritableNames` is the part
 * of the registry that an "inherit every tool" base takes (default: all of
 * it); allowlist names and unresolved detection always use the whole registry.
 */
export function computeResolvedToolNames(
	registryNames: string[],
	opts: ToolClampOptions,
	inheritableNames: string[] = registryNames,
): ToolClampResult {
	const registry = new Set(registryNames);
	const declared = [...(opts.allowedTools ?? []), ...(opts.disallowedTools ?? [])];
	const unresolved = declared.filter((n) => !registry.has(n));

	// Decision 17: undefined = inherit (no clamp from this side); [] = empty
	// allowlist (clamp to nothing but alwaysAllow). Empty denylist ≡ none.
	const hasAllow = opts.allowedTools !== undefined;
	const hasDeny = opts.disallowedTools !== undefined && opts.disallowedTools.length > 0;
	if (!hasAllow && !hasDeny) {
		return { resolved: undefined, unresolved };
	}

	const base = hasAllow ? (opts.allowedTools as string[]).filter((n) => registry.has(n)) : [...inheritableNames];
	const deny = new Set(opts.disallowedTools ?? []);
	const resolved = [...new Set([...base, ...(opts.alwaysAllow ?? [])])].filter((n) => !deny.has(n));
	return { resolved, unresolved };
}

/** Minimal session surface for the clamp. */
export interface ClampableSession {
	/** `exposure` is absent on hosts that predate it (treated as `direct`). */
	getAllTools(): Array<{ name: string; exposure?: string }>;
	/** Read only when the host policy excludes tools and the clamp itself changed nothing. Sessions without it are left as constructed. */
	getActiveToolNames?(): string[];
	setActiveToolsByName(names: string[]): void;
	/** Identity key of the declared-child record. Sessions without one are never recorded. */
	sessionManager?: unknown;
}

/** Same judgment as pi's `_isDeclarable`: only these tools are declared to the model, so only these are callable. */
function isInheritableExposure(exposure: string | undefined): boolean {
	return exposure === undefined || exposure === "direct" || exposure === "model-only";
}

/**
 * The record lives on `globalThis` under a `Symbol.for` key so that every copy
 * of this module in the process (a host bundle and a workspace package can
 * each carry one) reads and writes the same set.
 */
const DECLARED_CHILDREN_KEY = Symbol.for("@gigamori/pi-child-session-core:tool-declared-children");

function declaredChildren(): WeakSet<object> {
	const host = globalThis as { [DECLARED_CHILDREN_KEY]?: WeakSet<object> };
	const existing = host[DECLARED_CHILDREN_KEY];
	if (existing) return existing;
	const created = new WeakSet<object>();
	host[DECLARED_CHILDREN_KEY] = created;
	return created;
}

function isWeakKey(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * Whether the clamp that built this child's tool set resolved a declaration
 * (an allowlist, including an empty one, or a non-empty denylist). Pass the
 * child's `sessionManager`: the clamp keys on `session.sessionManager`, and pi
 * hands that same object to its extension runner as `ctx.sessionManager`.
 * False for a child that declared nothing, for a clamp that has not run yet,
 * and for any value that is not an object.
 */
export function isToolDeclaredChild(sessionManager: unknown): boolean {
	return isWeakKey(sessionManager) && declaredChildren().has(sessionManager);
}

/**
 * Apply the clamp to a child session. Returns the final active names, or
 * undefined when no clamp was applied at all.
 */
export function applyToolClamp(session: ClampableSession, opts: ToolClampOptions): string[] | undefined {
	const tools = session.getAllTools();
	const registryNames = tools.map((t) => t.name);
	const inheritableNames = tools.filter((t) => isInheritableExposure(t.exposure)).map((t) => t.name);
	const { resolved, unresolved } = computeResolvedToolNames(registryNames, opts, inheritableNames);
	// Host policy (host-policy.ts): applied last, over an allowlist, `alwaysAllow` and inherit-all alike. It is
	// not a declaration: it is never warned about as unresolved and does not mark the child as declared.
	const excluded = new Set(getChildHostPolicy()?.excludedTools ?? []);
	const withoutExcluded = (names: string[]): string[] => names.filter((name) => !excluded.has(name));
	if (unresolved.length > 0) {
		(opts.warn ?? console.warn)(`unresolved tool names: ${unresolved.join(", ")} — ignored`);
	}
	if (resolved !== undefined) {
		if (isWeakKey(session.sessionManager)) declaredChildren().add(session.sessionManager);
		const final = withoutExcluded(resolved);
		session.setActiveToolsByName(final);
		return final;
	}
	if (opts.inheritAll) {
		// ∪ alwaysAllow: consumer-mandated tools (e.g. the nested subagent tool)
		// are kept even if the registry enumeration were ever to exclude them.
		const all = withoutExcluded([...new Set([...inheritableNames, ...(opts.alwaysAllow ?? [])])]);
		session.setActiveToolsByName(all);
		return all;
	}
	if (excluded.size > 0 && session.getActiveToolNames) {
		const active = session.getActiveToolNames();
		const kept = withoutExcluded(active);
		if (kept.length !== active.length) {
			session.setActiveToolsByName(kept);
			return kept;
		}
	}
	return resolved;
}
