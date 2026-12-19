/**
 * Pi extension: llm-wiki
 *
 * Ports the CC plugin ai-agent-toolkit/plugins/llm-wiki/ to Pi extension
 * architecture. The Python common layer (llmwiki/ + bin/ + templates/) is
 * invoked via subprocess boundary (exec-bridge.ts); no Python code is imported.
 *
 * Design spec:
 *   _projects/pi-extensions-dev/project-notes/specs/llm-wiki-pi-port-design.md
 *
 * Implementation phases:
 *   P1 (this file): skeleton — no-op stubs only
 *   P3: exec-bridge full implementation
 *   P4: activation handlers (input + before_agent_start) ← this phase
 *   P5: skills / prompts registration via resources_discover
 */

// Type-only import (whole-`import type` form, deliberately NOT inline `type`
// modifiers): this package is physically vendored into pi-studio's VSIX at
// dist/node_modules/@gigamori/pi-llm-wiki/, where the installed layout has no
// ancestor node_modules that could resolve @earendil-works/pi-coding-agent. Any
// emitted runtime import of it therefore breaks the whole extension load. The
// whole-`import type` form is elided under both TS import-elision and
// verbatimModuleSyntax, so this stays safe if that flag is ever enabled.
// `getAgentDir()` used to be a value import here; it now arrives via the
// host-injected `agentDir` option (see createLlmWiki / _registerLlmWiki below).
// Design: _projects/pi-extensions-dev/project-notes/specs/llm-wiki-studio-bundle-design.md §v3
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	carriedHistoryLines,
	classifyResolveRc2,
	composeLookupLine,
	consumeStaleMarker,
	isBashAbsent,
	TOGGLE_MARKER_RE,
} from "./activation-logic.js";
import { resolveLlmWikiConfig } from "./config.js";
import {
	createExecBridge,
	execLlmwiki,
	resolveBaseDir,
	resolveExecTimeout,
	resolveRoot,
	toggleGet,
	toggleSet,
	toNativePath,
} from "./exec-bridge.js";
import type { LlmWikiReadOnlyOptions } from "./read-only.js";
import { registerLlmWikiReadOnly } from "./read-only-extension.js";

export type { LlmWikiReadOnlyOptions } from "./read-only.js";

/**
 * The version of the read-only form `createLlmWiki({ readOnly })` implements. A host that must never
 * load the writing tools checks this export before passing `readOnly`: a module without it predates
 * the option, ignores it, and registers `wiki_init` and `wiki_write`. The number changes only when the
 * meaning of the read-only form changes, so a host accepts the versions it knows and no other.
 */
export const LLM_WIKI_READ_ONLY_FORM = 1;

// ---------------------------------------------------------------------------
// Per-session state
// ---------------------------------------------------------------------------

interface FilingMarker {
	slug: string | null;
}

interface SessionState {
	/** Whether wiki is active for this session (set on first before_agent_start resolve). */
	wikiActive: boolean;
	/** One-shot filing marker (F1): set by input handler, consumed and cleared in before_agent_start. */
	filingMarker: FilingMarker | null;
	/** Loud-once exec bridge (F4): created once per session, reused across turns. */
	toggleBridge: ReturnType<typeof createExecBridge>;
	/** Loud-once guard for a non-NO-WIKI resolve-root exit 2 (theme5 (c)). */
	rc2Warned: boolean;
}

const sessionState = new Map<string, SessionState>();

// ---------------------------------------------------------------------------
// Regex patterns (from wiki_marker_inject.py FILE_MARKER_RE / TOGGLE_MARKER_RE)
// ---------------------------------------------------------------------------

// Filing marker `llm-wiki:file[=<page-slug>]` (wiki_marker_inject.py FILE_MARKER_RE).
// "start-or-after-whitespace" detection, case-insensitive. Slug after `=` is optional.
// Python source: re.compile(r"(?:^|\s)llm-wiki:file(?:=([A-Za-z0-9][\w-]*))?", re.IGNORECASE)
const FILE_MARKER_RE = /(?:^|\s)llm-wiki:file(?:=([A-Za-z0-9][\w-]*))?/i;

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

/**
 * Extension factory (createXxx 規約, mirrors createSkillForkExtension /
 * createTodolistExtension). `execTimeoutMs`, when passed, fixes the subprocess
 * timeout for every llmwiki spawn; an invalid value is clamped to the default
 * (resolveExecTimeout) and the config files are not read. When it is omitted —
 * the default export used by the pi CLI — the timeout is resolved from
 * `extensions/llm-wiki/config.json` (global, then the workspace of a trusted
 * project) on every call, from that call's ctx.
 *
 * `agentDir` is the resolved pi agent config directory (pi's `getAgentDir()`),
 * supplied by the host. It is the destination root for the agent install
 * (`<agentDir>/agents/`) and holds the global config layer. Hosts that vendor
 * this package physically — pi-studio's VSIX — MUST pass both `agentDir` and
 * `execTimeoutMs`: there, `@earendil-works/pi-coding-agent` is not resolvable
 * from the vendored location, so the lazy fallbacks below would throw. Omitting
 * them is supported for the pi CLI path, where the package is a real peer
 * dependency.
 *
 * `readOnly`, when passed, selects the read-only form (Restricted access): `wiki_init` and `wiki_write`
 * are not registered; the read tools `wiki_search` and `wiki_resolve_root` are, and refuse a wiki root that
 * `readOnly.isReadableRoot` rejects; `wiki:on|off` lives in session memory only; `session_start` installs no
 * agent; only a read-only `wiki-query` skill is offered and no prompt. Without it the extension is unchanged.
 */
export function createLlmWiki(opts?: {
	execTimeoutMs?: number;
	agentDir?: string;
	readOnly?: LlmWikiReadOnlyOptions;
}): ExtensionFactory {
	const fixedExecTimeoutMs = opts?.execTimeoutMs === undefined ? undefined : resolveExecTimeout(opts.execTimeoutMs);
	return (pi) => _registerLlmWiki(pi, fixedExecTimeoutMs, opts?.agentDir, opts?.readOnly);
}

export default function (pi: ExtensionAPI): void {
	createLlmWiki()(pi);
}

/**
 * Resolve the agent config dir: the host-injected value when present, otherwise
 * pi's own `getAgentDir()` loaded lazily. The import is deliberately dynamic —
 * a static one would be emitted into dist/index.js and break the physically
 * vendored copy (see the import-block comment at the top of this file). Lazy
 * evaluation means this line is never reached when a host injects `agentDir`.
 */
async function _resolveAgentDir(injected: string | undefined): Promise<string> {
	if (injected) return injected;
	const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
	return getAgentDir();
}

/**
 * pi's project config directory name (`.pi`), loaded lazily for the same reason
 * as {@link _resolveAgentDir}. Reached only when no host fixed `execTimeoutMs`.
 */
async function _resolveConfigDirName(): Promise<string> {
	const { CONFIG_DIR_NAME } = await import("@earendil-works/pi-coding-agent");
	return CONFIG_DIR_NAME;
}

function _registerLlmWiki(
	pi: ExtensionAPI,
	fixedExecTimeoutMs: number | undefined,
	agentDir?: string,
	readOnly?: LlmWikiReadOnlyOptions,
): void {
	const baseDir = resolveBaseDir();

	// The config files are re-read on every call, so a broken file would warn on
	// every turn; each distinct problem is reported once per extension instance.
	const configWarnings = new Set<string>();
	const warnConfig = (message: string): void => {
		if (configWarnings.has(message)) return;
		configWarnings.add(message);
		console.warn(`[llm-wiki] ${message}`);
	};

	/** The subprocess timeout for a call made under `ctx`: the host's fixed value, else the config files. */
	const execTimeoutFor = async (ctx: ExtensionContext): Promise<number> => {
		if (fixedExecTimeoutMs !== undefined) return fixedExecTimeoutMs;
		const scope = {
			agentDir: await _resolveAgentDir(agentDir),
			configDirName: await _resolveConfigDirName(),
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
		};
		return resolveLlmWikiConfig(scope, warnConfig).execTimeoutMs;
	};

	if (readOnly !== undefined) {
		registerLlmWikiReadOnly(pi, { readOnly, execTimeoutFor });
		return;
	}

	// ============================================================================
	// wiki_init tool (#22 案A — bootstrap $LLMWIKI_BIN 矛盾の解消)
	// /wiki-init runs BEFORE any wiki exists, so the [wiki-active] context (which
	// carries llmwiki_bin_dir) is never injected (before_agent_start returns early
	// on NO-WIKI). The skill therefore has no reliable CLI path and would guess.
	// Registering init as a TS tool routes it through the exec-bridge, which resolves
	// the CLI path via resolveBaseDir() internally — no shell path, no guessing. The
	// NO-WIKI dormancy of before_agent_start is unchanged; only the init call moves
	// off the agent's bash into this tool. See fix-design.md [S2][I] wiki-init.
	// ============================================================================
	pi.registerTool({
		name: "wiki_init",
		label: "Initialize LLM wiki",
		description:
			"Initialize a new llm-wiki at the given root and scope. Invoked by the /wiki-init skill " +
			"after it resolves the target root/scope. Runs the `llmwiki init` verb through the extension " +
			"exec-bridge (the CLI path is resolved internally — you do NOT pass a shell path). The verb " +
			"refuses to overwrite an existing wiki; on refusal its stderr is surfaced verbatim. Do not " +
			"call this unless bootstrapping a new wiki via /wiki-init.",
		parameters: Type.Object({
			root: Type.String({ description: "Absolute target wiki-root path (resolved by /wiki-init)." }),
			scope: Type.String({ description: "Scope label recorded in the wiki marker: pj | workspace | prompt." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			// Normalize an MSYS `/c/...` root to native `C:/...` — spawn (shell:false)
			// does no path munging, so a bare `/c/...` would mangle to `C:\c\...` in Python.
			const root = toNativePath(params.root);
			const result = await execLlmwiki("init", [root, "--scope", params.scope], {
				cwd: ctx.cwd,
				timeoutMs: await execTimeoutFor(ctx),
			});
			if (result.exitCode === 0) {
				const text = result.stdout.trim() || `wiki initialized at ${root} (scope: ${params.scope})`;
				return { content: [{ type: "text", text }], details: undefined };
			}
			// Non-zero (exit 2 = wiki already exists / bad args): surface the verb's stderr verbatim
			// and stop (throw is the ToolDefinition failure convention). Do NOT overwrite or repair.
			throw new Error(result.stderr.trim() || `wiki init failed (exit ${result.exitCode})`);
		},
	});

	// ============================================================================
	// wiki_write tool (#20 案B — Stage2 apply の型付き write gate)
	// The ingest apply-worker's ONLY write channel. Runs the `ingest-apply` verb
	// through the exec-bridge (UTF-8 env injected, CLI path resolved internally),
	// piping the page manifest on STDIN. Every byte still passes through the
	// Python write_tool.WriteSession gate (D19/D20 — the single gate
	// implementation is NOT duplicated here), the budget comes from the
	// .llmwiki.txn sidecar the driver wrote at begin, and the verb hard-refuses
	// without an open transaction (journal dir) — so this tool grants no write
	// capability outside a driver-owned ingest window. The verb also requires the
	// transaction token (`--txn=<token>`) that the driver's `begin` returned for THIS
	// item. The caller passes it as the required `txn` parameter, relayed from the
	// orchestrator by the model. This tool never reads the token from the sidecar or
	// the lock file: a token taken from disk would make every caller the owner again,
	// which is what the check exists to prevent.
	// ============================================================================
	pi.registerTool({
		name: "wiki_write",
		label: "Stage wiki page writes (ingest)",
		description:
			"Stage wiki page writes through the llm-wiki allowlist write gate (write_tool.WriteSession). " +
			"ONLY for the Stage2 ingest apply-worker (wiki-ingest-apply subagent): requires an open ingest " +
			"transaction (the driver's `begin` must hold the lock and journal) and reads its budget from the " +
			".llmwiki.txn sidecar. The `txn` parameter (required) is the transaction token the orchestrator " +
			"received from `begin` for this item and passed to you; a missing or foreign token is refused. " +
			"Projection origins (fe_b_prime / fe_pi_log) may target wiki/derived/ only. " +
			"On a rejected write the gate error (REJECTED <gate> <reason>) is surfaced verbatim — report it, " +
			"never retry around it. Do not call this outside a /wiki-ingest-docs or /wiki-ingest-sessions " +
			"apply step.",
		parameters: Type.Object({
			root: Type.String({ description: "Absolute wiki-root path ($WIKI_ROOT from the orchestrator)." }),
			origin: Type.String({
				description: "The begin JSON's origin, passed through verbatim: fe_b | fe_b_prime | fe_pi_log.",
			}),
			txn: Type.String({
				minLength: 1,
				description:
					"REQUIRED. The `txn` transaction token from THIS item's `begin` JSON, exactly as the " +
					"orchestrator passed it to you. The ingest-apply verb refuses a call without it (exit 64) " +
					"or with a token that is not the open transaction's (`lock ownership mismatch`, exit 2). " +
					"Never guess it and never take it from .llmwiki.txn or .llmwiki.lock; if the orchestrator " +
					"gave you none, do not call this tool and report it.",
			}),
			pages: Type.Array(
				Type.Object({
					rel_path: Type.String({ description: "Wiki-root-relative page path (POSIX)." }),
					content: Type.String({ description: "Full new page content." }),
				}),
				{
					description:
						"The page manifest — one entry for every rel_path of your cluster that has an `edits` entry " +
						"in the Stage1 blob, and no other rel_path.",
				},
			),
			cluster_ordinal: Type.Integer({
				minimum: 0,
				description:
					"REQUIRED. This cluster's 0-based ordinal from the orchestrator's plan-fanout list " +
					"(0 for the single-cluster case). The ingest-apply verb refuses a call without it " +
					"(exit 64) and appends this cluster's dispatch receipt to the .llmwiki.txn sidecar so " +
					"the orchestrator's finish can prove every planned cluster ran (C2). Pass it through " +
					"verbatim, exactly as the orchestrator gave it.",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const root = toNativePath(params.root);
			const manifest = JSON.stringify(params.pages);
			// C2: the REQUIRED 3rd positional is the 0-based cluster ordinal. The verb
			// parses it with int(argv[2]) and appends a per-cluster dispatch receipt so
			// `finish` can prove every planned cluster ran; it exits 64 without one.
			// typebox already validated it as a non-negative integer, so String() yields a
			// clean int-parseable arg.
			// The token rides as one `--txn=<token>` element, so a value that starts with `-`
			// cannot be read as a flag. The verb splits flags off before the positionals, so its
			// place before the ordinal does not matter. It comes from the tool parameter only.
			const applyArgs = [root, params.origin, `--txn=${params.txn}`, String(params.cluster_ordinal)];
			const result = await execLlmwiki("ingest-apply", applyArgs, {
				stdin: manifest,
				cwd: ctx.cwd,
				timeoutMs: await execTimeoutFor(ctx),
			});
			if (result.exitCode === 0) {
				// The engine reports dated lines it added back to a page on STDERR with exit 0
				// (`CARRIED history <rel_path> <n> of <m>`). Return those lines with `written:` so the
				// Stage2 worker can hand them to the orchestrator; other stderr text stays out.
				const carried = carriedHistoryLines(result.stderr);
				const written = result.stdout.trim() || "written: []";
				const text = carried.length === 0 ? written : `${written}\n${carried.join("\n")}`;
				return { content: [{ type: "text", text }], details: undefined };
			}
			// exit 2 = REFUSED no-journal SENTINEL — surface verbatim and stop.
			// (Usage errors now exit 64 (EX_USAGE) and REJECTED gate errors exit
			// non-0/2/64; both arrive as an ExecBridgeError thrown by execLlmwiki,
			// whose message carries stdout (the `REJECTED <gate> <reason>` line) then stderr.)
			throw new Error(
				(result.stdout.trim() ? `${result.stdout.trim()}\n` : "") +
					(result.stderr.trim() || `wiki_write failed (exit ${result.exitCode})`),
			);
		},
	});

	// ============================================================================
	// input handler (P4)
	// Detects llm-wiki:file[=<slug>] / wiki:on|off markers in event.text and
	// stores per-session state. Filing marker is one-shot (consume-on-read, F1).
	// Toggle is sticky (F3: state owned by common layer via subprocess).
	// See design spec §activation 設計.
	// ============================================================================
	pi.on("input", async (event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		if (!sid) return;
		const execTimeoutMs = await execTimeoutFor(ctx);

		// Initialise session state on first input if not already present.
		if (!sessionState.has(sid)) {
			sessionState.set(sid, {
				wikiActive: false,
				filingMarker: null,
				toggleBridge: createExecBridge(pi, execTimeoutMs),
				rc2Warned: false,
			});
		}
		const ss = sessionState.get(sid)!;

		const text = event.text ?? "";

		// Detect filing marker (one-shot, F1).
		const fileMatch = FILE_MARKER_RE.exec(text);
		if (fileMatch !== null) {
			const slug = fileMatch[1] ?? null;
			ss.filingMarker = { slug };
		}

		// Detect toggle marker (sticky, F3 — state lives in common layer).
		const toggleMatch = TOGGLE_MARKER_RE.exec(text);
		if (toggleMatch !== null) {
			const state = (toggleMatch[1] ?? "on").toLowerCase() as "on" | "off";
			// Resolve root to know where to store toggle (ignore NO-WIKI silently).
			// Pass sid so the toggle is stored against the session's OWN wiki (i:63).
			const resolution = await resolveRoot(ctx.cwd, execTimeoutMs, sid);
			if (resolution !== null) {
				await toggleSet(resolution.root, sid, state, execTimeoutMs);
			}
		}

		return undefined;
	});

	// ============================================================================
	// before_agent_start handler (P4)
	// Calls resolve-root via exec-bridge (DEC-E), injects [wiki-active] context
	// as display:false message when wiki is resolved. Implements loud-once
	// degradation for exec-bridge failures (F4).
	// See design spec §activation 設計.
	// ============================================================================
	pi.on("before_agent_start", async (event, ctx) => {
		// A run started by an idle `pi.sendMessage(..., { triggerTurn: true })` has no user prompt: do nothing, as on
		// pi before 1.2, which did not fire before_agent_start for such runs. No resolve-root/toggle spawns, no
		// [wiki-active] message, and a pending filing marker stays for the next user run. Checked as `=== "custom"`
		// so that an event without messageType, as sent by pi before 1.2, is still handled as a user run.
		if (event.messageType === "custom") {
			return undefined;
		}
		const sid = ctx.sessionManager.getSessionId();
		if (!sid) return;

		// (WS1 — subagent bash-instruction hang, task 2026-07-13) A session whose
		// active tool set has no `bash` (e.g. the wiki-ingest-extract/apply
		// subagents, clamped to read/grep or a write-only tool by their agent
		// frontmatter) cannot act on the wiki:on bash-exception clause this
		// handler would otherwise inject — it can only call the tool it doesn't
		// have, fail with "Tool bash not found", and retry without bound. Detected
		// via the capability keys (selectedTools, hiddenTools), not agent identity,
		// so it generalizes to any bash-less child session. `selectedTools`
		// undefined means the default [read, bash, edit, write] (main-session
		// shape) — bash present. A bash the host hides from the model
		// (`hiddenTools`, e.g. codemode's `only` mode) counts as absent too: the
		// model has no direct bash call to act on the clause. The suppression
		// itself happens below, BEFORE resolve-root, so such a session skips the
		// two toggle/resolve subprocesses entirely.
		const bashAbsent = isBashAbsent(event.systemPromptOptions);
		const execTimeoutMs = await execTimeoutFor(ctx);

		// Ensure session state exists (before_agent_start may fire before input on session resume).
		if (!sessionState.has(sid)) {
			sessionState.set(sid, {
				wikiActive: false,
				filingMarker: null,
				toggleBridge: createExecBridge(pi, execTimeoutMs),
				rc2Warned: false,
			});
		}
		const ss = sessionState.get(sid)!;

		// (WS1) Suppress the ENTIRE wiki injection for a bash-less session, ahead
		// of the resolve-root / toggle subprocesses (they cost two spawns per turn
		// and none of their output is actionable here — this session carries no
		// wiki context at all, wiki:on or wiki:off). Keyed on capability, so it is
		// symmetric across the toggle and generalizes beyond the ingest subagents.
		if (bashAbsent) {
			// Consume any one-shot filing marker so it cannot misfire on a later
			// healthy turn (parity with the dormant early-returns below). A subagent
			// won't carry one in practice, but never drop intent silently.
			if (ss.filingMarker !== null) {
				console.warn("[llm-wiki] filing marker dropped (bash-absent session)");
				ss.filingMarker = null;
			}
			return undefined;
		}

		// (theme5 (g)) Consume a stale one-shot filing marker on any dormant early
		// return so it cannot misfire on the next healthy turn, and log the silent
		// drop. UI-level warning rides on (c)/F4 — no independent notification.
		const dropStaleFilingMarker = (): void => {
			const { next, dropped } = consumeStaleMarker(ss.filingMarker);
			ss.filingMarker = next;
			if (dropped) {
				console.warn("[llm-wiki] filing marker dropped (wiki dormant/bridge unavailable)");
			}
		};

		// Resolve root: use the loud-once bridge for failure handling (F4).
		// We do the resolve-root call via the direct resolveRoot helper (which uses
		// execLlmwiki internally) but wrap it through the session bridge so that
		// spawn failures are tracked per-session and emit loud-once warnings.
		// Thread the session id (theme1 i:63): the resolver's pj scope reads
		// `_projects/_state/<sid>.json` first so concurrent sessions on different
		// projects each resolve their OWN wiki.
		const resolveResult = await ss.toggleBridge.exec("resolve-root", ["--sid", sid], { cwd: ctx.cwd });

		if (resolveResult === null) {
			// Bridge has already failed once and emitted loud-once warning — dormant.
			dropStaleFilingMarker();
			return undefined;
		}

		if (resolveResult.exitCode === 2) {
			dropStaleFilingMarker();
			// (theme5 (c)) exit 2 is overloaded: the NO-WIKI sentinel is genuinely
			// dormant, but usage/protocol errors from cli.py also map to 2 and must
			// not be hidden as silently as an absent wiki. Warn loud-once on those.
			if (classifyResolveRc2(resolveResult.stderr) === "error" && !ss.rc2Warned) {
				ss.rc2Warned = true;
				const firstLine = resolveResult.stderr.trim().split("\n")[0] ?? "";
				const message =
					`[llm-wiki] resolve-root returned a non-dormant error (exit 2): ${firstLine}. ` +
					"Wiki inactive for this session.";
				// Same channel as F4 loud-once: pi.sendMessage (display:true), console fallback.
				try {
					pi.sendMessage({ customType: "llm-wiki-resolve-error", content: message, display: true }, {});
				} catch {
					console.warn(message);
				}
			}
			// NO-WIKI, or an error already warned once this session → dormant, no output.
			return undefined;
		}

		// Parse resolve-root output: "<root>\n<scope>\n" (one value per line
		// since 2026-08-07; previously a single "<root>\t<scope>" line).
		//
		// This parse is deliberately a SECOND implementation of what
		// exec-bridge.ts's resolveRoot() does, because this call goes through
		// ss.toggleBridge.exec() for its loud-once failure tracking and gets a
		// raw ExecResult back rather than the bridge helper's parsed pair. Both
		// must move together whenever the CLI's output shape changes: this
		// site's failure mode is silent — an unparsed response drops the whole
		// turn to dormant below, so [wiki-active] simply stops being injected
		// and the extension appears to do nothing at all, with no error.
		const newlineIdx = resolveResult.stdout.indexOf("\n");
		const root = newlineIdx === -1 ? "" : resolveResult.stdout.slice(0, newlineIdx).trim();
		const scope = newlineIdx === -1 ? "" : resolveResult.stdout.slice(newlineIdx + 1).trim();
		if (root === "" || scope === "") {
			// Unexpected output format — treat as NO-WIKI (dormant).
			// (theme5 (g)) Consume the stale filing marker here too so it cannot
			// misfire on the next healthy turn (mirrors the bridge-null / rc2 sites).
			dropStaleFilingMarker();
			return undefined;
		}

		// Get current toggle state via subprocess (F3: common layer owns toggle state).
		const toggleState = await toggleGet(root, sid, execTimeoutMs);

		// Consume filing marker (F1: one-shot, clear immediately after reading).
		const filingMarker = ss.filingMarker;
		ss.filingMarker = null;

		// Compose context injection string.
		let contextString: string;

		if (toggleState === "off") {
			// wiki:off — suppress wiki injection, emit minimal off notice.
			contextString =
				"[wiki:off] Wiki is OFF for this session. Emit `[wiki:off]` in your " +
				"response leading lines (mirrors `[pj:...]`). Do NOT read or write " +
				"wiki pages this turn. Send `wiki:on` to re-enable.";
			// (theme5 (g) fail-visible) The one-shot filing marker was consumed above
			// but is dropped in the off branch. Do not drop it silently: warn on the
			// console and surface the drop in the model-visible off notice so the
			// user's filing intent is not lost without a trace.
			if (filingMarker !== null) {
				console.warn("[llm-wiki] filing marker dropped (wiki:off)");
				contextString +=
					"\nNote: a filing instruction (`llm-wiki:file`) was received this turn but was " +
					"DROPPED because wiki is OFF. Re-send `wiki:on` and the filing marker to file this " +
					"conversation.";
			}
		} else {
			// wiki:on — full wiki-active injection.
			// Expose bin dir so skills/prompts/agents can resolve the llmwiki CLI path.
			// Forward-slash form: prompts concatenate this into `$LLMWIKI_BIN/llmwiki`
			// for bash execution (wiki-ingest-docs.md, wiki-lint.md) — a native win32
			// backslash form would produce a mixed-separator path (`C:\...\bin/llmwiki`).
			const { join: joinFn } = await import("node:path");
			const binDir = joinFn(baseDir, "bin").replace(/\\/g, "/");
			contextString =
				"[wiki-active]\n" +
				`active wiki: ${root} (scope: ${scope})\n` +
				`llmwiki_bin_dir: ${binDir}\n` +
				// D6 (session-id wiring): expose the running session id so the
				// prompt-layer bash `resolve-root` can thread `--sid` and hit the
				// resolver's session-aware pj fast-path (_projects/_state/<sid>.json),
				// instead of skipping the pj scope, which would resolve a different wiki
				// when concurrent sessions are open on different projects. The extension's
				// own resolve-root already threads --sid; this closes the same gap for the
				// prompts' re-resolution.
				// No bash working-directory exception is stated here on purpose. Granting
				// exceptions to a gate is the gate's own call, not the constrained
				// extension's: the Workspace Sandbox system prompt already carries a
				// generic exception for host/extension-injected tool/bin directories,
				// which covers `llmwiki_bin_dir`.
				`session_id: ${sid}\n` +
				// The look-up command for THIS wiki (the vendored `search` verb is a content search
				// over page bodies); mirrors the look-up command the CC marker hook injects.
				composeLookupLine(binDir, root);

			// Mirrors wiki_marker_inject.py:174-192 — wiki-query Step 3 detects this literal `[llm-wiki:file]` tag.
			if (filingMarker !== null) {
				const slug = filingMarker.slug;
				contextString +=
					"\n\n[llm-wiki:file] The user explicitly requested filing via the " +
					"`llm-wiki:file` marker. After answering, you MUST file the answer via " +
					"the FE-A path (wiki-query SKILL Step 3) — this is mandatory, not " +
					"optional. Per the `llm-wiki:` marker rule this is an explicit request: " +
					"do NOT ask for any confirmation (skip the write_mode pre-apply " +
					"confirmation); still emit the one-line resolved-value declaration for " +
					"the record (D5).";
				if (slug !== null) {
					contextString +=
						` Target page name is \`${slug}\` -> \`wiki/derived/${slug}.md\`. ` +
						"Do NOT choose the page name yourself.";
				} else {
					contextString +=
						" No slug given: generate the page name from the answer content " +
						"(page name is not deterministic here).";
				}
			}

			contextString += `\nwiki toggle: ${toggleState}`;
		}

		// Return as CustomMessage (display:false = LLM-visible, UI-hidden).
		return {
			message: {
				customType: "llm-wiki-active",
				content: contextString,
				display: false,
			},
		};
	});

	// ============================================================================
	// session_shutdown — cleanup per-session state
	// ============================================================================
	pi.on("session_shutdown", async (_event, ctx) => {
		const sid = ctx.sessionManager.getSessionId();
		if (sid) {
			sessionState.delete(sid);
		}
	});

	// ============================================================================
	// resources_discover — skills and prompts registration (P5)
	// Registers SKILL.md paths (wiki-init / wiki-query / wiki-view) and
	// prompt .md paths (CC commands/*.md equivalents) via skillPaths / promptPaths.
	// .md files are copied to dist/ during build (shx cp -r src/skills dist/ etc.).
	// See design spec §前提事実 fact 4, cc-individual→pi mapping table.
	// ============================================================================
	pi.on("resources_discover", async () => {
		const { join: joinFn } = await import("node:path");
		return {
			skillPaths: [
				joinFn(baseDir, "dist", "skills", "wiki-init", "SKILL.md"),
				joinFn(baseDir, "dist", "skills", "wiki-query", "SKILL.md"),
				joinFn(baseDir, "dist", "skills", "wiki-view", "SKILL.md"),
				joinFn(baseDir, "dist", "skills", "wiki-view-stop", "SKILL.md"),
			],
			promptPaths: [
				joinFn(baseDir, "dist", "prompts", "wiki-lint.md"),
				joinFn(baseDir, "dist", "prompts", "wiki-promote.md"),
				joinFn(baseDir, "dist", "prompts", "wiki-reindex.md"),
				joinFn(baseDir, "dist", "prompts", "wiki-ingest-docs.md"),
				joinFn(baseDir, "dist", "prompts", "wiki-ingest-sessions.md"),
				joinFn(baseDir, "dist", "prompts", "wiki-file.md"),
			],
		};
	});

	// ============================================================================
	// Agent install handler (P5, §agent 配布)
	// The subagent package discovers agents ONLY from fixed paths:
	//   <agentDir>/agents/  (global)
	//   .pi/agents/         (project, CWD ancestors)
	// resources_discover does NOT accept agentPaths, so extension-bundled agents
	// are invisible unless copied there. We install on session_start (first session
	// of the process) to ensure agents are available before any ingest is dispatched.
	//
	// Strategy: copy src/agents/*.md to <agentDir>/agents/ if not present or if
	// content differs. Log once per agent on first install. Never overwrite with
	// identical content (idempotent). Does not remove agents on uninstall.
	// ============================================================================
	let _agentInstallDone = false;
	pi.on("session_start", async () => {
		if (_agentInstallDone) return;
		_agentInstallDone = true;

		const { join: joinFn } = await import("node:path");
		const { readdir, readFile, writeFile, mkdir, stat } = await import("node:fs/promises");

		const agentSrcDir = joinFn(baseDir, "dist", "agents");
		const agentDstDir = joinFn(await _resolveAgentDir(agentDir), "agents");

		// Ensure destination directory exists.
		try {
			await mkdir(agentDstDir, { recursive: true });
		} catch {
			// mkdir with recursive:true does not throw if dir exists; other errors are
			// transient and we don't want to crash the session on an install glitch.
			return;
		}

		// List agent .md files in src (via dist copy).
		let agentFiles: string[];
		try {
			const entries = await readdir(agentSrcDir);
			agentFiles = entries.filter((f) => f.endsWith(".md"));
		} catch {
			// dist/agents not present yet (pre-build dev). Skip silently.
			return;
		}

		for (const filename of agentFiles) {
			const srcPath = joinFn(agentSrcDir, filename);
			const dstPath = joinFn(agentDstDir, filename);

			let srcContent: string;
			try {
				srcContent = await readFile(srcPath, "utf8");
			} catch {
				continue;
			}

			// Check if destination exists and matches.
			let needsWrite = true;
			try {
				await stat(dstPath);
				const dstContent = await readFile(dstPath, "utf8");
				if (dstContent === srcContent) needsWrite = false;
			} catch {
				// File does not exist — needs write.
			}

			if (needsWrite) {
				try {
					await writeFile(dstPath, srcContent, "utf8");
					console.log(`[llm-wiki] installed agent: ${dstPath}`);
				} catch (err) {
					console.warn(`[llm-wiki] failed to install agent ${filename}:`, err);
				}
			}
		}
	});
}
