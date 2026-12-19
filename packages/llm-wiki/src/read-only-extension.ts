/**
 * Registration of the read-only form of the llm-wiki extension (createLlmWiki `readOnly` option).
 *
 * No tool, hook or resource of this form writes: no wiki_init / wiki_write, no toggle file, no agent
 * install, no filing marker, and only a read-only wiki-query skill. The wiki is searched through the
 * wiki_search tool, which accepts only a root the host's readable-roots decision accepts.
 */

import { join } from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { classifyResolveRc2, TOGGLE_MARKER_RE } from "./activation-logic.js";
import {
	createExecBridge,
	type ExecResult,
	execLlmwiki,
	resolveBaseDir,
	resolveRoot,
	toNativePath,
} from "./exec-bridge.js";
import {
	absoluteRoot,
	composeReadOnlyLookupLine,
	isRootReadable,
	type LlmWikiReadOnlyOptions,
	parseResolveRootStdout,
	type ResolvedWiki,
	resolveProjectWiki,
	wikiSelectsQmdBackend,
} from "./read-only.js";

type Toggle = "on" | "off";

interface ReadOnlySession {
	toggle: Toggle;
	bridge: ReturnType<typeof createExecBridge>;
	rc2Warned: boolean;
}

export interface ReadOnlyDeps {
	readOnly: LlmWikiReadOnlyOptions;
	execTimeoutFor: (ctx: ExtensionContext) => Promise<number>;
}

const MAX_RESULTS = 50;

function textResult(text: string): AgentToolResult<undefined> {
	return { content: [{ type: "text", text }], details: undefined };
}

/** Register the read-only form: the two read tools, the toggle held in memory, and the read-only skill. */
export function registerLlmWikiReadOnly(pi: ExtensionAPI, deps: ReadOnlyDeps): void {
	const { readOnly, execTimeoutFor } = deps;
	const baseDir = resolveBaseDir();
	const sessions = new Map<string, ReadOnlySession>();

	const sessionFor = (sid: string, execTimeoutMs: number): ReadOnlySession => {
		let session = sessions.get(sid);
		if (session === undefined) {
			session = { toggle: "on", bridge: createExecBridge(pi, execTimeoutMs), rc2Warned: false };
			sessions.set(sid, session);
		}
		return session;
	};

	/**
	 * The session's wiki: the pj scope from the taskflow state dir, else the other scopes through the
	 * resolver without `--sid` (so it never reads an `_projects/_state` of the working folder).
	 */
	const resolveWiki = async (
		ctx: ExtensionContext,
		sid: string,
		resolveOtherScopes: () => Promise<ResolvedWiki | null>,
	): Promise<ResolvedWiki | null> => {
		const pj = resolveProjectWiki(ctx.cwd, sid, readOnly.taskflowStateDir);
		return pj ?? (await resolveOtherScopes());
	};

	const resolveWikiForTool = async (
		ctx: ExtensionContext,
		sid: string,
		timeoutMs: number,
		overrideRoot: string | undefined,
	): Promise<ResolvedWiki> => {
		const found: ResolvedWiki | null =
			overrideRoot !== undefined && overrideRoot.trim() !== ""
				? { root: absoluteRoot(overrideRoot.trim(), ctx.cwd), scope: "prompt" }
				: await resolveWiki(ctx, sid, () => resolveRoot(ctx.cwd, timeoutMs));
		if (found === null) {
			throw new Error(
				"NO-WIKI: no wiki resolved for this working folder. Pass `root`, or open the wiki root folder itself.",
			);
		}
		const root = absoluteRoot(found.root, ctx.cwd);
		if (!isRootReadable(root, readOnly.isReadableRoot)) {
			throw new Error(`REFUSED: the wiki root ${root} is outside the folders this session may read.`);
		}
		return { root, scope: found.scope };
	};

	pi.registerTool({
		name: "wiki_resolve_root",
		label: "Resolve LLM wiki root",
		description:
			"Report which wiki this session reads: its root, the scope that resolved it and the session's " +
			"wiki:on/off state. Reads nothing from the wiki itself. Fails when no wiki resolves or when the " +
			"root is outside the folders this session may read.",
		parameters: Type.Object({
			root: Type.Optional(
				Type.String({
					description: "Absolute wiki-root path to check instead of resolving one (the --root override).",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const sid = ctx.sessionManager.getSessionId();
			const timeoutMs = await execTimeoutFor(ctx);
			const wiki = await resolveWikiForTool(ctx, sid, timeoutMs, params.root);
			const toggle = sessions.get(sid)?.toggle ?? "on";
			return textResult(`${wiki.root}\n${wiki.scope}\nwiki toggle: ${toggle}`);
		},
	});

	pi.registerTool({
		name: "wiki_search",
		label: "Search LLM wiki",
		description:
			"Search the page bodies of the active llm-wiki (wiki/ and wiki/derived/). Put the distinctive nouns " +
			"and identifiers the pages would contain into `q`, separated by spaces; Japanese and English " +
			"spellings may be mixed. Returns the best matches first, one block per page: `<tier> <rel_path>`, " +
			"the matched terms and the matching lines. `<rel_path>` is relative to the wiki root: Read the page " +
			"as `<wiki root>/<rel_path>`. Never writes. Refused while the session's wiki is off or when the " +
			"root is outside the folders this session may read.",
		parameters: Type.Object({
			q: Type.String({ minLength: 1, description: "Distinctive words the pages would contain, space separated." }),
			root: Type.Optional(
				Type.String({ description: "Absolute wiki-root path. Omit it to search the active wiki." }),
			),
			k: Type.Optional(
				Type.Integer({ minimum: 1, maximum: MAX_RESULTS, description: "How many pages to return (default 10)." }),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const sid = ctx.sessionManager.getSessionId();
			const timeoutMs = await execTimeoutFor(ctx);
			if ((sessions.get(sid)?.toggle ?? "on") === "off") {
				throw new Error("wiki is OFF for this session. Send `wiki:on` to search it again.");
			}
			const wiki = await resolveWikiForTool(ctx, sid, timeoutMs, params.root);
			if (wikiSelectsQmdBackend(wiki.root)) {
				throw new Error(
					"REFUSED: this wiki selects the qmd search backend, which builds an index inside the wiki. " +
						"The read-only form does not search it.",
				);
			}
			const args = [toNativePath(wiki.root), `--q=${params.q}`];
			if (params.k !== undefined) args.push(`--k=${params.k}`);
			const result: ExecResult = await execLlmwiki("search", args, { cwd: ctx.cwd, timeoutMs });
			if (result.exitCode === 0) {
				const hits = result.stdout.trim();
				return textResult(hits !== "" ? hits : result.stderr.trim() || "[search] no page matched");
			}
			throw new Error(result.stderr.trim() || `wiki_search failed (exit ${result.exitCode})`);
		},
	});

	pi.on("input", async (event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		if (!sid) return undefined;
		const match = TOGGLE_MARKER_RE.exec(event.text ?? "");
		if (match !== null) {
			sessionFor(sid, await execTimeoutFor(ctx)).toggle = (match[1] ?? "on").toLowerCase() as Toggle;
		}
		return undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType === "custom") return undefined;
		const sid = ctx.sessionManager.getSessionId();
		if (!sid) return undefined;
		const session = sessionFor(sid, await execTimeoutFor(ctx));

		const wiki = await resolveWiki(ctx, sid, async () => {
			const result = await session.bridge.exec("resolve-root", [], { cwd: ctx.cwd });
			if (result === null) return null;
			if (result.exitCode === 2) {
				warnResolveError(pi, session, result);
				return null;
			}
			return parseResolveRootStdout(result.stdout) ?? null;
		});
		if (wiki === null) return undefined;
		const root = absoluteRoot(wiki.root, ctx.cwd);
		if (!isRootReadable(root, readOnly.isReadableRoot)) return undefined;

		const content =
			session.toggle === "off"
				? "[wiki:off] Wiki is OFF for this session. Emit `[wiki:off]` in your response leading lines " +
					"(mirrors `[pj:...]`). Do NOT search or read wiki pages this turn. Send `wiki:on` to re-enable."
				: "[wiki-active]\n" +
					`active wiki: ${root} (scope: ${wiki.scope})\n` +
					`session_id: ${sid}\n` +
					`${composeReadOnlyLookupLine(root)}\n` +
					"wiki toggle: on";
		return { message: { customType: "llm-wiki-active", content, display: false } };
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		if (sid) sessions.delete(sid);
	});

	pi.on("resources_discover", async () => {
		return { skillPaths: [join(baseDir, "dist", "skills", "wiki-query-readonly", "SKILL.md")] };
	});
}

/** An exit 2 that is not the NO-WIKI sentinel is a protocol error: say so once per session. */
function warnResolveError(pi: ExtensionAPI, session: ReadOnlySession, result: ExecResult): void {
	if (classifyResolveRc2(result.stderr) === "dormant" || session.rc2Warned) return;
	session.rc2Warned = true;
	const firstLine = result.stderr.trim().split("\n")[0] ?? "";
	const message = `[llm-wiki] resolve-root returned a non-dormant error (exit 2): ${firstLine}. Wiki inactive for this session.`;
	try {
		pi.sendMessage({ customType: "llm-wiki-resolve-error", content: message, display: true }, {});
	} catch {
		console.warn(message);
	}
}
