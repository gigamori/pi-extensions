/**
 * Pure activation-time decisions for before_agent_start, extracted so they are
 * unit-testable without an ExtensionAPI / session mock (theme5 (c) + (g)).
 */

// Session toggle `wiki:on|off` (wiki_marker_inject.py TOGGLE_MARKER_RE).
// "start-or-after-whitespace", case-insensitive, word-boundary on value.
// Python source: re.compile(r"(?:^|\s)wiki:(on|off)\b", re.IGNORECASE)
export const TOGGLE_MARKER_RE = /(?:^|\s)wiki:(on|off)\b/i;

/**
 * Classify a resolve-root exit-2 result by its stderr.
 *
 * Since the theme1 i:39 exit-code split, cli.py returns exit 64 (EX_USAGE) for
 * usage/protocol errors, so a normal exit 2 is the genuine `NO-WIKI` sentinel and
 * reaches here only via the sentinel path. This classifier is kept as
 * defense-in-depth: an OLD vendored CLI (pre-split) or a future drift could still
 * put a non-NO-WIKI message on an exit-2, and treating every exit 2 as dormant
 * would hide a broken wiki as silently as an absent one. Dormant only when some
 * stderr line is exactly `NO-WIKI` (after trim): cli.py may print diagnostic lines
 * such as `pj-skip: ...` before the sentinel, so the whole stderr is not compared.
 * Any exit-2 stderr without a `NO-WIKI` line is surfaced (fail-visible). Bias is
 * toward "error": an unrecognised future sentinel warns rather than hides.
 */
export function classifyResolveRc2(stderr: string): "dormant" | "error" {
	return stderr.split("\n").some((line) => line.trim() === "NO-WIKI") ? "dormant" : "error";
}

/**
 * Decide the fate of a one-shot filing marker on a turn that will go dormant
 * (bridge unavailable / NO-WIKI / usage error) before the normal consume point.
 *
 * The marker must be cleared so it does not misfire on the next healthy turn, and
 * the drop is reported (`dropped`) so the caller can log the silent loss.
 */
export function consumeStaleMarker<T>(marker: T | null): { next: null; dropped: boolean } {
	return { next: null, dropped: marker !== null };
}

/**
 * Decide whether the session has no usable `bash`, from the
 * `before_agent_start` event's `systemPromptOptions`.
 *
 * Absent when `selectedTools` is given and lacks `bash`, or when `hiddenTools`
 * lists `bash`: the host hides that tool from the model (codemode's `only`
 * mode exposes tools through scripts only), so the model has no direct bash
 * call to act on the wiki:on bash-exception clause.
 * `selectedTools` undefined means the default tool set (bash present);
 * `hiddenTools` undefined or empty (hosts that predate it) hides nothing.
 */
export function isBashAbsent(
	options: { selectedTools?: readonly string[]; hiddenTools?: readonly string[] } | undefined,
): boolean {
	const selectedTools = options?.selectedTools;
	const hiddenTools = options?.hiddenTools;
	if (Array.isArray(hiddenTools) && hiddenTools.includes("bash")) return true;
	return Array.isArray(selectedTools) && !selectedTools.includes("bash");
}

/**
 * The `[wiki-active]` look-up paragraph: the exact `search` command for the resolved
 * wiki, one line with literal values (no shell variable), and how to read its output.
 * `binDir` is the forward-slash form of `<package>/bin`; `root` is the resolved root as
 * printed by `resolve-root`.
 */
export function composeLookupLine(binDir: string, root: string): string {
	const command = `uv run --script "${binDir}/llmwiki" search "${root}" --q "<distinctive words>"`;
	return (
		`look-up command: ${command} ` +
		'(for example --q "retry backoff 上限": distinctive nouns and identifiers separated by ' +
		"spaces; Japanese and English phrasings may be mixed). Before you answer something the wiki " +
		"may hold, look it up with this command and Read the pages that look relevant. It prints one " +
		"block per matching page, best first: a header line `<tier> <rel_path>` (the path is relative " +
		"to the wiki root), the matched terms, and the matching lines. Do not search the wiki with " +
		"grep, rg, findstr or any other way. A subagent may not receive this context: when you " +
		"delegate work that needs the wiki, pass the search command to the subagent."
	);
}

/**
 * The `CARRIED history <rel_path> <n> of <m>` lines of an `ingest-apply` run's stderr, in
 * order. The verb prints them on stderr with exit 0 when the engine added back dated
 * lines a page left out (the lines under `## Earlier dated lines`); `wiki_write` returns
 * them with `written:` so the Stage2 worker can hand them to the orchestrator. Every other
 * stderr line is left out.
 */
export function carriedHistoryLines(stderr: string): string[] {
	return stderr
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("CARRIED history "));
}
