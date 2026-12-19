/**
 * Tool-name resolution for child declarations (decision 19).
 *
 * Claude Code writes tool grants as `Bash(git:*)` / `Read` / `Edit(src/**)`:
 * a tool name plus an optional argument SPECIFIER in parentheses. pi's tool
 * layer is all-or-nothing per tool name, so a specifier cannot be honoured
 * here. Decision 19 resolves the entry to its leading name and reports the
 * widening, rather than dropping the whole entry (which clamped the child to
 * an empty tool set) or enforcing the specifier (which would not buy safety:
 * `Bash(git:*)` still admits `git push --force` / `git reset --hard`, and the
 * destructive variants cannot be enumerated).
 *
 * The specifier TEXT is preserved verbatim on the returned entries so a later
 * enforcement layer can consume it without re-deriving it from the raw
 * declaration. Its grammar (`:` / `*`) is deliberately NOT interpreted here.
 */

/** Canonical pi built-in tool names (the `ToolName` union). */
export const PI_BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"];

/**
 * Normalized (lowercase) declared name → canonical pi tool name. Right side is
 * exclusively existing pi tool names (no aspirational mappings). NotebookEdit
 * has no pi equivalent and is omitted on purpose: it stays unresolved and is
 * dropped by the clamp rather than being silently mapped onto bash/edit.
 * WebSearch / WebFetch are not built-ins either: they map to the Claude Agent
 * SDK extension tools through {@link webToolName} and resolve against the
 * child registry like any other extension tool.
 */
const TOOL_NAME_ALIASES: Record<string, string> = {
	read: "read",
	bash: "bash",
	edit: "edit",
	write: "write",
	grep: "grep",
	find: "find",
	ls: "ls",
	powershell: "powershell",
	readfile: "read",
	writefile: "write",
	editfile: "edit",
	glob: "find",
};

export interface DeclaredToolEntry {
	/** The entry exactly as declared, specifier included. */
	raw: string;
	/** The entry with its `(...)` specifier removed. */
	name: string;
	/** Verbatim text between the specifier parentheses. Undefined when the entry carried none. */
	specifier?: string;
}

/**
 * Split `Bash(git:*)` into `{ name: "Bash", specifier: "git:*" }`. Nesting is
 * tracked so `Bash(foo(bar))` keeps its whole specifier. An unbalanced opening
 * paren takes the rest of the entry as the specifier rather than throwing —
 * a malformed declaration should degrade, not break child construction.
 */
export function splitToolSpecifier(entry: string): DeclaredToolEntry {
	const raw = entry.trim();
	const open = raw.indexOf("(");
	if (open === -1) return { raw, name: raw };

	let depth = 0;
	let close = -1;
	for (let i = open; i < raw.length; i++) {
		if (raw[i] === "(") depth++;
		else if (raw[i] === ")") {
			depth--;
			if (depth === 0) {
				close = i;
				break;
			}
		}
	}
	const specifier = close === -1 ? raw.slice(open + 1) : raw.slice(open + 1, close);
	return { raw, name: raw.slice(0, open).trim(), specifier };
}

/** Canonical pi name for a declared name, or undefined when it is not a built-in. */
export function canonicalToolName(declaredName: string): string | undefined {
	return TOOL_NAME_ALIASES[declaredName.toLowerCase()];
}

/**
 * Claude Code Web tool name (normalized, lowercase) → the pi tool name the
 * Claude Agent SDK extension registers (design agent-sdk-web-v1 §8.1, D7).
 * Kept apart from TOOL_NAME_ALIASES: these are extension tools, so they go to
 * `customNames` and resolve against the child registry, and the mapping does
 * not depend on the webTools setting.
 */
const WEB_TOOL_NAME_MAP: Record<string, string> = {
	websearch: "claude_web_search",
	webfetch: "claude_web_fetch",
};

/** pi tool name of a Claude Code Web tool name (case-insensitive), or undefined for any other name. */
export function webToolName(declaredName: string): string | undefined {
	return WEB_TOOL_NAME_MAP[declaredName.toLowerCase()];
}

/** The name a specifier-stripped declared name stands for: built-in alias, then CC Web name, else itself. */
function effectiveToolName(declaredName: string): string {
	return canonicalToolName(declaredName) ?? webToolName(declaredName) ?? declaredName;
}

export interface ResolvedDeclaredTools {
	/** Canonical built-in tool names (deduped). */
	tools: string[];
	/**
	 * Specifier-stripped names that are not built-ins — candidate
	 * extension-registered tools (e.g. `wiki_write`). The caller matches these
	 * against the child registry; unknown ones are dropped by the clamp.
	 */
	customNames: string[];
	/** Every entry that carried a specifier, in declaration order. */
	widened: DeclaredToolEntry[];
}

/**
 * Resolve a declared tool list into clamp inputs. An absent/empty declaration
 * returns the full built-in set, matching the "omitted = inherit" contract of
 * the callers (decision 10); the callers are still responsible for keeping
 * `undefined` (inherit everything, extension tools included) distinct from
 * `[]` (allow nothing, decision 17) before reaching the clamp.
 */
export function resolveDeclaredTools(entries: string[] | undefined): ResolvedDeclaredTools {
	if (!entries || entries.length === 0) {
		return { tools: [...PI_BUILTIN_TOOL_NAMES], customNames: [], widened: [] };
	}

	const tools = new Set<string>();
	const customNames: string[] = [];
	const widened: DeclaredToolEntry[] = [];
	for (const entry of entries) {
		const parsed = splitToolSpecifier(entry);
		if (!parsed.name) {
			// A malformed entry such as `(x)` has no name to resolve. Keep the raw
			// text so the clamp reports it through its `unresolved tool names`
			// warning instead of dropping it unobserved.
			if (parsed.raw && !customNames.includes(parsed.raw)) customNames.push(parsed.raw);
			continue;
		}
		if (parsed.specifier !== undefined) widened.push(parsed);

		// The alias table wins over the child registry: a declared `glob` always
		// means the built-in `find`, even if an extension registered a tool
		// literally named `glob` (which would then be unreachable from
		// frontmatter). Built-in parity is the priority; the collision is
		// recorded as a behaviour change in design §3.11.
		const canonical = canonicalToolName(parsed.name);
		if (canonical) {
			tools.add(canonical);
			continue;
		}
		// CC WebSearch / WebFetch → the SDK extension's tool names (§8.1).
		const custom = webToolName(parsed.name) ?? parsed.name;
		if (!customNames.includes(custom)) customNames.push(custom);
	}
	return { tools: [...tools], customNames, widened };
}

export interface ToolClampAllowlist {
	/**
	 * Value for `ToolClampOptions.allowedTools`: `undefined` = inherit every
	 * active tool (decision 10), `[]` = allow nothing (decision 17), otherwise
	 * the resolved built-in + candidate custom names.
	 */
	allowedTools: string[] | undefined;
	/** Specifier-bearing entries, to be passed to {@link formatWidenedToolWarnings} AFTER the clamp. */
	widened: DeclaredToolEntry[];
}

/**
 * Turn a raw declaration into clamp input, preserving the three-way contract
 * that `undefined` (inherit), `[]` (empty set) and a non-empty list are
 * distinct. Shared by both child-session call sites so the distinction cannot
 * drift between them.
 */
export function buildToolClampAllowlist(declared: string[] | undefined): ToolClampAllowlist {
	if (declared === undefined) return { allowedTools: undefined, widened: [] };
	if (declared.length === 0) return { allowedTools: [], widened: [] };

	const { tools, customNames, widened } = resolveDeclaredTools(declared);
	return { allowedTools: [...tools, ...customNames], widened };
}

/**
 * Warning lines for specifier-bearing entries that SURVIVED the clamp, i.e.
 * whose bare tool the child actually ended up holding. Entries whose name did
 * not resolve against the child registry were dropped and are already covered
 * by the clamp's own `unresolved tool names` warning — reporting them as
 * widened too would claim a grant that was never made.
 */
export function formatWidenedToolWarnings(
	widened: readonly DeclaredToolEntry[],
	activeToolNames: readonly string[],
): string[] {
	const active = new Set(activeToolNames);
	const lines: string[] = [];
	for (const entry of widened) {
		const effective = effectiveToolName(entry.name);
		if (!active.has(effective)) continue;
		lines.push(
			`permission WIDENED: '${entry.raw}' granted as '${effective}' — pi has no argument-level tool restriction, so the specifier could not be honoured`,
		);
	}
	return lines;
}

export interface ResolvedDenylist {
	/** Value for `ToolClampOptions.disallowedTools`. `undefined`/`[]` pass through unchanged (decision 17: `[]` ≡ no denylist). */
	disallowedTools: string[] | undefined;
	/** Specifier-bearing deny entries that were EXCLUDED from `disallowedTools` (decision 20), for {@link formatUnhonoredDenyWarnings}. */
	unhonoredSpecifiers: DeclaredToolEntry[];
}

/**
 * Resolve a declared `disallowedTools:` / `disallowed-tools:` list (decision 20).
 *
 * Unlike the allowlist, a denylist specifier is NOT resolved to its leading
 * name: `disallowed-tools: Bash(git:*)` denying all of `bash` would deny MORE
 * than declared (the mirror problem of decision 19's widening, but in the
 * unsafe direction — a denylist may only shrink, never grow, what it removes).
 * Such entries are dropped from the denylist entirely and reported separately
 * via `unhonoredSpecifiers` (formatUnhonoredDenyWarnings) rather than passed
 * through as unresolved raw text — the child registry could never match
 * `Bash(git:*)` anyway, so passing it through would only produce a generic
 * "unresolved tool names" warning that does not explain WHY the denial did
 * nothing or how to fix it.
 *
 * A malformed entry with no name (e.g. `(x)`) is NOT a specifier case here:
 * it is kept as raw text so the clamp's own `unresolved tool names` warning
 * still surfaces it (mirrors decision 19 / F5 — never drop silently).
 */
export function resolveDeclaredDenylist(entries: string[] | undefined): ResolvedDenylist {
	if (entries === undefined || entries.length === 0) {
		return { disallowedTools: entries, unhonoredSpecifiers: [] };
	}

	const disallowedTools: string[] = [];
	const unhonoredSpecifiers: DeclaredToolEntry[] = [];
	for (const entry of entries) {
		const parsed = splitToolSpecifier(entry);
		if (!parsed.name) {
			disallowedTools.push(parsed.raw);
			continue;
		}
		if (parsed.specifier !== undefined) {
			unhonoredSpecifiers.push(parsed);
			continue;
		}
		disallowedTools.push(effectiveToolName(parsed.name));
	}
	return { disallowedTools, unhonoredSpecifiers };
}

/**
 * Warning lines for deny entries whose specifier could not be honoured
 * (decision 20). Fires only when the entry's bare tool is still active after
 * the clamp — denying a tool the child never had anyway is not worth
 * reporting, and would misreport a denial as "not applied" for a tool that
 * was already absent (mirrors the active-gate in formatWidenedToolWarnings).
 */
export function formatUnhonoredDenyWarnings(
	unhonoredSpecifiers: readonly DeclaredToolEntry[],
	activeToolNames: readonly string[],
): string[] {
	const active = new Set(activeToolNames);
	const lines: string[] = [];
	for (const entry of unhonoredSpecifiers) {
		const bare = effectiveToolName(entry.name);
		if (!active.has(bare)) continue;
		lines.push(
			`denial NOT applied: '${entry.raw}' — pi cannot restrict tool arguments; to deny the whole tool, use '${bare}'`,
		);
	}
	return lines;
}
