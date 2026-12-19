/**
 * Child declaration parsing (propagation design §3.1, decisions 10-13).
 *
 * Two artifact dialects, one semantics:
 *   - agent def frontmatter (camelCase): tools / disallowedTools / extensions
 *   - fork SKILL.md frontmatter (kebab-case): allowed-tools / disallowed-tools / extensions
 * Non-fork skills are out of scope (decision 13): their frontmatter is never
 * parsed through here, and unknown keys are silently absorbed upstream.
 */

export interface ChildDeclaration {
	/** Extension package names to load (npm package.json name, exact match). Undefined = environment default set. */
	extensions?: string[];
	/**
	 * Tool allowlist, as RAW declared entries — any Claude Code argument
	 * specifier is preserved verbatim (`Bash(git:*)`, not `bash`), so nothing
	 * is lost before `resolveDeclaredTools` (decision 19). Undefined = inherit
	 * all active tools (decision 10).
	 */
	tools?: string[];
	/** Tool denylist (same raw-entry shape), applied after the allowlist: resolved = (tools ?? all) − disallowedTools. */
	disallowedTools?: string[];
}

/**
 * Accept `a, b` strings or string arrays; anything else → undefined.
 * Decision 17: an explicit ARRAY is preserved even when empty ([] = empty
 * set: allow nothing / bring nothing), while an absent key, a null value, or
 * an empty comma-string stays undefined (= environment default / inherit).
 */
function toNameList(value: unknown): string[] | undefined {
	if (typeof value === "string") {
		const items = value
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		return items.length > 0 ? items : undefined;
	}
	if (Array.isArray(value)) {
		return value
			.filter((v): v is string => typeof v === "string")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	return undefined;
}

/**
 * Split a tool declaration into entries on commas AND whitespace, but only
 * where they sit OUTSIDE parentheses (decision 19). Claude Code writes
 * `allowed-tools` space-separated with specifiers that themselves contain
 * spaces (`Bash(uv run python *) Bash(mv *) Read Write Edit`); comma-only
 * splitting kept that whole line as ONE entry, which then matched nothing in
 * the registry and clamped the child to an empty tool set. Comma-separated
 * declarations keep splitting exactly as before.
 */
function splitToolEntries(value: string): string[] {
	const entries: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of value) {
		if (ch === "(") depth++;
		else if (ch === ")") depth = Math.max(0, depth - 1);

		if (depth === 0 && (ch === "," || /\s/.test(ch))) {
			if (current.trim()) entries.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) entries.push(current.trim());
	return entries;
}

/**
 * Tool-list variant of {@link toNameList}: same decision-17 empty semantics,
 * but entries are split with {@link splitToolEntries}. Applied to `tools:` /
 * `disallowedTools:` only — `extensions:` and `model:` values are npm names
 * and model ids, which never carry specifiers and must not be whitespace-split.
 */
function toToolNameList(value: unknown): string[] | undefined {
	if (typeof value === "string") {
		const items = splitToolEntries(value);
		return items.length > 0 ? items : undefined;
	}
	if (Array.isArray(value)) {
		return value.filter((v): v is string => typeof v === "string").flatMap(splitToolEntries);
	}
	return undefined;
}

/**
 * Parse a `model:` declaration into an ordered fallback list (MF1-MF3 of the
 * model-fallback-list design). Accepts a single string (comma-split) or a
 * string array (order preserved = fallback priority). An explicit EMPTY array
 * means UNSPECIFIED (MF3): a model is not a permission set, so decision 17's
 * empty-set semantics do not apply — resolution falls through to the next
 * cascade source and ultimately inherits ctx.model (the host session model).
 */
export function parseModelList(value: unknown): string[] | undefined {
	const list = toNameList(value);
	return list && list.length > 0 ? list : undefined;
}

/** Parse an agent-def frontmatter object (camelCase keys, decision 12). */
export function parseAgentDeclaration(frontmatter: Record<string, unknown>): ChildDeclaration {
	return {
		extensions: toNameList(frontmatter.extensions),
		tools: toToolNameList(frontmatter.tools),
		disallowedTools: toToolNameList(frontmatter.disallowedTools),
	};
}

/** Parse a fork SKILL.md frontmatter object (kebab-case keys, decision 12). */
export function parseForkSkillDeclaration(frontmatter: Record<string, unknown>): ChildDeclaration {
	return {
		extensions: toNameList(frontmatter.extensions),
		tools: toToolNameList(frontmatter["allowed-tools"]),
		disallowedTools: toToolNameList(frontmatter["disallowed-tools"]),
	};
}
