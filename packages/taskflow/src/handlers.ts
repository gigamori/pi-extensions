/**
 * handlers: pi.on registrations for the §5 event table (§2, §12 item 4).
 * Reads events.ts, runs matching entries through hook-runner.ts (via the
 * notify.ts loud-once gate), classifies with hook-stdout.ts, and converts
 * each entry's ApplyEffect into the Pi-shaped return value or `pi.sendMessage`
 * call §5 specifies.
 *
 * Registers every §5 row Pi runs — all but row 9, which events.ts leaves out.
 * `session_before_compact` (row 8, D-7) calls the SDK's `compact()` when the
 * flush hook produces a save-instruction line (events.ts's `apply` only
 * classifies that line; the `ctx`-dependent `compact()` call lives here, per
 * events.ts's header comment).
 *
 * `mode: "child-ledger"` (D-13) is enforced two ways: registration itself is
 * skipped for `agent_end` / `session_before_compact` (see the
 * `mode === "full"` guards below), `before_agent_start` gets a child-ledger
 * handler of its own, and events.ts's `modes` narrows the events a
 * child-ledger instance does register to the rows it keeps. That
 * `before_agent_start` handler runs the adapter's own child_context.py row,
 * which hooks.json does not register: `pj:<project>` within the first 500
 * characters of a child's prompt brings that project's index and rules as a
 * `taskflow-child-context` message. It skips a child the Agent tool started
 * (agent-marker.ts), and it has no `input` rewrite, no `onProjectResolved`
 * and no state of its own. `tool_result` runs the
 * write/edit/bash/read ledger rows, substituting the parent's session id
 * (lineage-sid.ts's `getParentSessionId`) for the child's own before building
 * stdin, so `touched_capture.py`/`read_capture.py` write to the PARENT's
 * ledger. `tool_call` runs the `notes_scan_gate.py` deny row only, under the
 * child's own session id (the gate never reads it): CC runs plugin
 * PreToolUse hooks on a subagent's calls too, and the user chose to carry
 * over the deny row alone (the `notes_index_reminder.py` row stays
 * full-only). `session_compact` and `session_start` stay registered in both
 * modes — neither is in D-13's exclusion list, and see this file's own
 * `registerHandlers` for why each is still correct to keep.
 */

import { getOpenCodeSessionHeaders, type ImageContent, PI_ATTRIBUTION, type TextContent } from "@earendil-works/pi-ai";
import {
	compact,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolCallEvent,
	type ToolResultEvent,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { isAgentToolChild } from "./agent-marker.js";
import type { ApplyEffect, EventTableEntry, PiTaskflowEvent, TaskflowMode } from "./events.js";
import { EVENTS } from "./events.js";
import { type HookOutput, HookTimeoutError, runHook, type TaskflowLogFn } from "./hook-runner.js";
import type { AssistantTextMessage, HookStdinCommon } from "./hook-stdin.js";
import {
	buildPreCompactStdin,
	buildSessionStartCompactStdin,
	buildStopStdin,
	buildToolUseStdin,
	buildUserPromptSubmitStdin,
} from "./hook-stdin.js";
import { classifyHookOutput, type HookOutcome } from "./hook-stdout.js";
import { getParentSessionId } from "./lineage-sid.js";
import { createHookGate } from "./notify.js";
import { type PrepareHookView, resolveTimeoutMs, type TaskflowHookView } from "./options.js";
import { isTaskflowReadonly, readProjectFromState } from "./project-notify.js";
import { promptInvokesSkill, rewriteProjectSkillInput } from "./skill-invocation.js";
import { mapToolInput } from "./tool-input.js";

export interface HandlersConfig {
	vendorRoot: string;
	env: Record<string, string> | undefined;
	mode: TaskflowMode;
	onProjectResolved: ((project: string, sessionId: string) => void) | undefined;
	log: TaskflowLogFn;
	/** Read-only host seam (options.ts's `prepareHookView`); unset leaves every hook running in the session's own cwd. */
	prepareHookView?: PrepareHookView;
	/** options.ts's `hookTimeoutMs`, called for each hook run; unset leaves every hook its default timeout. */
	hookTimeoutMs?: () => number | undefined;
}

/**
 * The only scripts that read project files and so get `includeProjectFiles` for their view: the UserPromptSubmit
 * rows that inject a project's index and rules. Every other script, including one a later row adds, gets none.
 */
const VIEW_PROJECT_FILE_SCRIPTS: readonly string[] = ["hooks/session_init.py", "hooks/child_context.py"];

function needsProjectFiles(entry: EventTableEntry, isUserPromptSubmit: boolean): boolean {
	return (
		isUserPromptSubmit &&
		entry.ccEvent === "UserPromptSubmit" &&
		entry.scripts.every((script) => VIEW_PROJECT_FILE_SCRIPTS.includes(script))
	);
}

const STOP_BLOCK_WARN_THRESHOLD = 3;
/** §5 row 10: CC fires no Stop on a user interrupt, and StopFailure (not Stop) on an API error. */
const NO_STOP_REASONS: readonly unknown[] = ["aborted", "error"];

function buildCommon(ctx: ExtensionContext): HookStdinCommon {
	return {
		sessionId: ctx.sessionManager.getSessionId(),
		transcriptPath: ctx.sessionManager.getSessionFile() ?? "",
		cwd: ctx.cwd,
	};
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function matchingEntries(piEvent: PiTaskflowEvent, mode: TaskflowMode, toolName?: string): EventTableEntry[] {
	return EVENTS.filter((entry) => entry.piEvent === piEvent && entry.modes.includes(mode) && entry.match(toolName));
}

/**
 * D-7's `compact()` call needs this same conversion `agent-session.ts`'s own
 * (private, unexported) `withoutDeletedHeaders` performs before its own
 * `compact()` calls: `ModelRegistry.getApiKeyAndHeaders`'s `headers` field is
 * `ProviderHeaders` (exported by `@earendil-works/pi-ai`; the structural
 * shape is used here instead of the name), which allows a `null`
 * "this default header is deleted" tombstone value that `compact()`'s own
 * `headers?: Record<string, string>` parameter does not accept.
 */
function withoutDeletedHeaders(headers: Record<string, string | null> | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

/**
 * Copied from pi v1.5.2's `mergeHeaders` (`core/model-runtime.ts:157-171`, private): a header in
 * `override` replaces any same-named header in `base`, whatever its case. `ModelRuntime.prepareRequest`
 * (`:690-697`) merges OpenCode's session header under a request's own headers this way.
 */
function mergeHeaders(
	base: Record<string, string | null> | undefined,
	override: Record<string, string | null> | undefined,
): Record<string, string | null> | undefined {
	if (!base && !override) {
		return undefined;
	}
	const merged = { ...base };
	for (const [name, value] of Object.entries(override ?? {})) {
		const lowerName = name.toLowerCase();
		for (const existingName of Object.keys(merged)) {
			if (existingName.toLowerCase() === lowerName) {
				delete merged[existingName];
			}
		}
		merged[name] = value;
	}
	return merged;
}

/**
 * §5 row 10: skip the Stop hook when the run's signal is already aborted, or
 * when the last assistant message stopped on an abort or an error. The signal
 * covers an abort during a tool call, which leaves that message at `toolUse`.
 */
function skipsStop(messages: readonly unknown[], signal: AbortSignal | undefined): boolean {
	if (signal?.aborted) {
		return true;
	}
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index] as { role?: unknown; stopReason?: unknown } | null | undefined;
		if (message?.role !== "assistant") {
			continue;
		}
		return NO_STOP_REASONS.includes(message.stopReason);
	}
	return false;
}

/** §3: an entry receiving a kind outside its own `accepts` is ignored, with a warning unless it is the ordinary empty `none`. */
function interpretOutcome(entry: EventTableEntry, outcome: HookOutcome, log: TaskflowLogFn): ApplyEffect {
	if (!entry.accepts.includes(outcome.kind)) {
		if (outcome.kind !== "none") {
			log(
				"warn",
				`${entry.scripts[0]} returned unexpected output kind "${outcome.kind}" (expected ${entry.accepts.join("/")})`,
			);
		}
		return { kind: "none" };
	}
	return entry.apply?.(outcome) ?? { kind: "none" };
}

/**
 * AgentMessage's real shape (from @earendil-works/pi-agent-core /
 * @earendil-works/pi-ai) is not exported from this package's boundary
 * (verified: `ResourcesDiscoverEvent`/`Result` and `ToolResultEventResult`
 * are absent too — see the package README's "Same-shape items" section).
 * `AssistantTextMessage` only needs `role` and an array `content` of blocks
 * carrying `type`/`text`, so this defensively narrows rather than casting.
 */
function toAssistantTextMessages(messages: readonly unknown[]): AssistantTextMessage[] {
	return messages.map((message) => {
		const role = typeof (message as { role?: unknown }).role === "string" ? (message as { role: string }).role : "";
		const rawContent = (message as { content?: unknown }).content;
		const content = Array.isArray(rawContent)
			? rawContent.filter(
					(block): block is { type: string; text?: string } =>
						typeof block === "object" && block !== null && typeof (block as { type?: unknown }).type === "string",
				)
			: [];
		return { role, content };
	});
}

export function registerHandlers(pi: ExtensionAPI, config: HandlersConfig): void {
	const { vendorRoot, env, mode, onProjectResolved, log, prepareHookView, hookTimeoutMs } = config;
	const hookGate = createHookGate(pi, log);
	let stopBlockCount = 0;
	// Per session: the project of the input the `input` handler just rewrote, for the next before_agent_start only.
	const pendingSkillProject = new Map<string, { project: string; skill: string }>();

	async function disposeView(view: { dispose: () => void | Promise<void> }): Promise<void> {
		try {
			await view.dispose();
		} catch (err) {
			log("warn", `taskflow: hook view dispose failed (${errorMessage(err)})`);
		}
	}

	async function runEntry(
		entry: EventTableEntry,
		stdin: Record<string, unknown>,
		ctx: ExtensionContext,
		isUserPromptSubmit: boolean,
	): Promise<HookOutcome> {
		if (hookGate.disabled()) {
			return { kind: "none" };
		}
		if (!prepareHookView) {
			return runScripts(entry, stdin, ctx.cwd, isUserPromptSubmit, false);
		}
		// Read-only host seam: the hooks run in a view the host prepared, never in the session's own cwd. Whatever keeps
		// a view from being used keeps the hooks from running (a loud, session-wide failure, like a spawn failure).
		if (!isTaskflowReadonly(env)) {
			hookGate.reportFailure("taskflow: prepareHookView requires TASKFLOW_READONLY=1, so no hook was run");
			return { kind: "none" };
		}
		let view: TaskflowHookView | undefined;
		try {
			view = await prepareHookView(ctx.cwd, needsProjectFiles(entry, isUserPromptSubmit));
		} catch (err) {
			hookGate.reportFailure(`taskflow: hook view could not be prepared (${errorMessage(err)}), so no hook was run`);
			return { kind: "none" };
		}
		if (typeof view?.cwd !== "string" || view.cwd === "" || typeof view.dispose !== "function") {
			if (typeof view?.dispose === "function") {
				await disposeView(view);
			}
			hookGate.reportFailure("taskflow: hook view has no usable cwd or dispose, so no hook was run");
			return { kind: "none" };
		}
		try {
			// The view's cwd replaces the session's; the transcript path is blank so a hook cannot browse the owner's transcript or its sibling files.
			return await runScripts(
				entry,
				{ ...stdin, cwd: view.cwd, transcript_path: "" },
				view.cwd,
				isUserPromptSubmit,
				true,
			);
		} finally {
			// runScripts awaits each script in turn, so every hook has settled (exited, timed out or failed to spawn) here.
			await disposeView(view);
		}
	}

	async function runScripts(
		entry: EventTableEntry,
		stdin: Record<string, unknown>,
		cwd: string,
		isUserPromptSubmit: boolean,
		inView: boolean,
	): Promise<HookOutcome> {
		let last: HookOutput = { kind: "none" };
		for (const scriptRel of entry.scripts) {
			try {
				// §3: no abort signal — a user abort neither kills a running hook nor changes the gate.
				last = await runHook(scriptRel, stdin, {
					cwd,
					vendorRoot,
					timeoutMs: resolveTimeoutMs(isUserPromptSubmit, hookTimeoutMs?.()),
					env,
					log,
					// A view is removed once the hooks settle: a timed-out hook must have exited by then.
					awaitExitAfterKill: inView,
				});
			} catch (err) {
				const message = errorMessage(err);
				// D-4: a timeout is this script's "no output"; the entry's later scripts and later hooks still run.
				if (err instanceof HookTimeoutError) {
					hookGate.reportTimeout(message);
					last = { kind: "none" };
					continue;
				}
				// §3: a spawn failure is the only failure that disables hooks for the session.
				hookGate.reportFailure(message);
				return { kind: "none" };
			}
		}
		return classifyHookOutput(last);
	}

	function notifyProjectResolved(sessionId: string, cwd: string): void {
		if (!onProjectResolved) {
			return;
		}
		// D-10: skip the callback when the state file cannot be read; an empty `project` is still passed on.
		const project = readProjectFromState(cwd, sessionId, env);
		if (project !== undefined) {
			onProjectResolved(project, sessionId);
		}
	}

	// Adapter-internal bookkeeping, not one of §5's 10 CC-mapped rows — D-13's
	// exclusion list names only CC-mapped registrations, and a child-ledger
	// instance's own tool_result handler still runs through the same
	// hookGate below, so it still needs this reset on its own session start.
	pi.on("session_start", () => {
		hookGate.reset();
		stopBlockCount = 0;
	});

	// D-13: registered in both modes. In child-ledger mode events.ts's `modes`
	// leaves only the notes_scan_gate.py deny row (CC parity: CC runs plugin
	// PreToolUse hooks on a subagent's calls; the deny row alone, per the user's
	// decision), so a child's write/edit matches no row and returns at once.
	// stdin keeps the child's own session id: the gate reads only path, pattern
	// and cwd, so it judges a child with no lineage entry the same way.
	pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
		if (hookGate.disabled()) {
			return;
		}
		const matching = matchingEntries("tool_call", mode, event.toolName);
		if (matching.length === 0) {
			return;
		}
		let toolInput = event.input as Record<string, unknown>;
		// A hook in a view sees the view's cwd, but the Grep gate must still judge the directory the Grep searches: a Grep with no path searches the session's cwd, so say so.
		if (prepareHookView && event.toolName === "grep" && toolInput.path === undefined) {
			toolInput = { ...toolInput, path: "." };
		}
		const mapped = mapToolInput(event.toolName, toolInput, ctx.cwd);
		if (!mapped) {
			return;
		}
		const stdin = buildToolUseStdin(buildCommon(ctx), "PreToolUse", mapped.toolName, mapped.input);
		for (const entry of matching) {
			const outcome = await runEntry(entry, stdin, ctx, false);
			const effect = interpretOutcome(entry, outcome, log);
			if (effect.kind === "block") {
				return { block: true, reason: effect.reason };
			}
			if (effect.kind === "sendMessage") {
				pi.sendMessage(
					{ customType: effect.customType, content: effect.content, display: effect.display },
					{ deliverAs: effect.deliverAs, triggerTurn: effect.triggerTurn },
				);
			}
		}
		return;
	});

	// D-13: registered in both modes; in child-ledger mode it runs the write/edit/bash/read ledger rows under the parent's session id.
	pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
		// §5: CC fires PostToolUse only for a tool call that succeeded (a failed one fires
		// PostToolUseFailure, which the vendored hooks.json does not register).
		if (event.isError) {
			return;
		}
		if (hookGate.disabled()) {
			return;
		}
		const matching = matchingEntries("tool_result", mode, event.toolName);
		if (matching.length === 0) {
			return;
		}
		const mapped = mapToolInput(event.toolName, event.input, ctx.cwd);
		if (!mapped) {
			return;
		}
		const common = buildCommon(ctx);
		if (mode === "child-ledger") {
			// D-13: attribute this child's write/read to the PARENT's ledger by
			// substituting session_id — only session_id (§5's v6 注記 to §4's
			// tool-input row), never cwd/transcript_path. No lineage entry (an
			// in-memory child) means nothing to attribute to: do nothing.
			const parentSessionId = getParentSessionId(ctx.sessionManager.getEntries());
			if (parentSessionId === undefined) {
				return;
			}
			common.sessionId = parentSessionId;
		}
		const stdin = buildToolUseStdin(common, "PostToolUse", mapped.toolName, mapped.input);
		let appendedText: string | undefined;
		for (const entry of matching) {
			const outcome = await runEntry(entry, stdin, ctx, false);
			const effect = interpretOutcome(entry, outcome, log);
			if (effect.kind === "appendText") {
				appendedText = effect.text;
			}
		}
		if (appendedText === undefined) {
			return;
		}
		const appended: TextContent = { type: "text", text: appendedText };
		const content: (TextContent | ImageContent)[] = [...event.content, appended];
		// The host drops `structuredContent` when a handler replaces `content` alone
		// (ToolResultEventResult). The appended text is for the model; a programmatic caller
		// (codemode's `bash`, whose outputSchema it reads) still needs the structured result.
		return event.structuredContent === undefined
			? { content }
			: { content, structuredContent: event.structuredContent };
	});

	// D-13: registered in child-ledger mode too, but inert there — this row's
	// entry is `modes: FULL` only (events.ts), so `matchingEntries` returns
	// none for it in that mode.
	pi.on("session_compact", async (_event, ctx) => {
		if (hookGate.disabled()) {
			return;
		}
		const matching = matchingEntries("session_compact", mode);
		if (matching.length === 0) {
			return;
		}
		const stdin = buildSessionStartCompactStdin(buildCommon(ctx));
		for (const entry of matching) {
			await runEntry(entry, stdin, ctx, false);
		}
	});

	if (mode === "child-ledger") {
		// Adapter-specific (no CC plugin counterpart): child_context.py reads `pj:` from the first 500 characters of the
		// child's prompt and returns that project's index and rules. It reads and writes no state, so this handler reports
		// no project to onProjectResolved and has no pending skill project.
		pi.on("before_agent_start", async (event, ctx) => {
			// As in full mode: a run started by an idle `pi.sendMessage(..., { triggerTurn: true })` has no user prompt.
			if (event.messageType === "custom") {
				return;
			}
			if (isAgentToolChild(ctx.sessionManager.getEntries())) {
				return;
			}
			if (hookGate.disabled()) {
				return;
			}
			const stdin = buildUserPromptSubmitStdin(buildCommon(ctx), event.prompt);
			let contextText: string | undefined;
			for (const entry of matchingEntries("before_agent_start", mode)) {
				const outcome = await runEntry(entry, stdin, ctx, true);
				const effect = interpretOutcome(entry, outcome, log);
				if (effect.kind === "beforeAgentStartContext") {
					contextText = effect.text;
				}
			}
			if (contextText === undefined) {
				return;
			}
			// A customType of its own, so a log tells a child's injection from the parent's taskflow-context.
			return { message: { customType: "taskflow-child-context", content: contextText, display: false } };
		});
	}

	// D-13: `input`, `agent_end` and `session_before_compact` are not child-ledger registrations, and its
	// before_agent_start is the handler above.
	if (mode === "full") {
		// Adapter-specific (no CC plugin counterpart): `pj:X /progress sub` and `/progress sub pj:X` become `/skill:progress sub`, so the host expands the skill; the project travels in pendingSkillProject.
		pi.on("input", async (event, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			pendingSkillProject.delete(sessionId);
			if (event.source === "extension" || event.streamingBehavior) {
				return;
			}
			// Read-only mode (TASKFLOW_READONLY=1): the host rejects /progress and /pj-rules, so the text is not turned into a skill command.
			if (isTaskflowReadonly(env)) {
				return;
			}
			const rewritten = rewriteProjectSkillInput(event.text);
			if (!rewritten) {
				return;
			}
			pendingSkillProject.set(sessionId, { project: rewritten.project, skill: rewritten.skill });
			return { action: "transform" as const, text: rewritten.text };
		});

		pi.on("before_agent_start", async (event, ctx) => {
			// A run started by an idle `pi.sendMessage(..., { triggerTurn: true })` has no user prompt: skip it, as on pi
			// before 1.2, which did not fire before_agent_start for such runs. Checked as `=== "custom"` so that an event
			// without messageType, as sent by pi before 1.2, is still handled as a user run.
			if (event.messageType === "custom") {
				return;
			}
			const common = buildCommon(ctx);
			const pending = pendingSkillProject.get(common.sessionId);
			pendingSkillProject.delete(common.sessionId);
			// The hook reads `pj:` only near the start of its prompt; event.prompt itself stays as the model sees it.
			const hookPrompt =
				pending && promptInvokesSkill(event.prompt, pending.skill)
					? `pj:${pending.project} ${event.prompt}`
					: event.prompt;
			let contextText: string | undefined;
			if (!hookGate.disabled()) {
				const matching = matchingEntries("before_agent_start", mode);
				const stdin = buildUserPromptSubmitStdin(common, hookPrompt);
				for (const entry of matching) {
					const outcome = await runEntry(entry, stdin, ctx, true);
					const effect = interpretOutcome(entry, outcome, log);
					if (effect.kind === "beforeAgentStartContext") {
						contextText = effect.text;
					}
				}
			}
			// §5 row 7, D-12 path 2: runs once this event's hooks are done (or skipped), whatever their outcome or hookGate state; still inside before_agent_start, so before the model responds.
			notifyProjectResolved(common.sessionId, ctx.cwd);
			if (contextText === undefined) {
				return;
			}
			return { message: { customType: "taskflow-context", content: contextText, display: false } };
		});

		pi.on("agent_end", async (event, ctx) => {
			if (hookGate.disabled()) {
				return;
			}
			if (skipsStop(event.messages, ctx.signal)) {
				return;
			}
			const matching = matchingEntries("agent_end", mode);
			if (matching.length === 0) {
				return;
			}
			const stdin = buildStopStdin(buildCommon(ctx), toAssistantTextMessages(event.messages));
			for (const entry of matching) {
				const outcome = await runEntry(entry, stdin, ctx, false);
				const effect = interpretOutcome(entry, outcome, log);
				if (effect.kind !== "sendMessage") {
					continue;
				}
				stopBlockCount += 1;
				if (stopBlockCount >= STOP_BLOCK_WARN_THRESHOLD) {
					log("warn", `taskflow Stop block returned ${stopBlockCount} times this session`);
				}
				pi.sendMessage(
					{ customType: effect.customType, content: effect.content, display: effect.display },
					{ deliverAs: effect.deliverAs, triggerTurn: effect.triggerTurn },
				);
			}
		});

		// D-13: not one of child-ledger's registrations (see the `mode === "full"` guard above).
		pi.on("session_before_compact", async (event, ctx) => {
			if (hookGate.disabled()) {
				return;
			}
			const matching = matchingEntries("session_before_compact", mode);
			if (matching.length === 0) {
				return;
			}
			const stdin = buildPreCompactStdin(buildCommon(ctx), event.reason, event.customInstructions);
			let customInstructions: string | undefined;
			for (const entry of matching) {
				const outcome = await runEntry(entry, stdin, ctx, false);
				const effect = interpretOutcome(entry, outcome, log);
				if (effect.kind === "compaction") {
					customInstructions = effect.customInstructions;
				}
			}
			// §5 row 8, "none" (the common case, no pending progress to preserve): nothing to convert, default compaction proceeds untouched.
			if (customInstructions === undefined) {
				return;
			}
			// D-7: ctx.model undefined, its provider missing, or its auth unresolved — drop the save-instruction line and fall back to the default path (single warning, not a thrown error).
			if (!ctx.model) {
				log("warn", "taskflow: PreCompact save-instruction line dropped (no model selected)");
				return;
			}
			// D-7: summarize through the model's own provider. Without a streamFn, compact() uses
			// pi-ai's compat completeSimple, whose registry holds only the builtin APIs, so a
			// provider an extension registers (pi-claude-agent-sdk, for one) always fails there.
			const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
			if (!provider?.streamSimple) {
				log(
					"warn",
					`taskflow: PreCompact save-instruction line dropped (no streamSimple for provider "${ctx.model.provider}")`,
				);
				return;
			}
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
			if (!auth.ok) {
				log("warn", `taskflow: PreCompact save-instruction line dropped (${auth.error})`);
				return;
			}
			// D-7: the same baseUrl override the host applies when it prepares a request.
			const model = auth.baseUrl ? { ...ctx.model, baseUrl: auth.baseUrl } : ctx.model;
			// D-7: Pi v1.7.0's getClientIdentity (core/client-identity.ts) and OpenCode's session header.
			const providerStream = provider.streamSimple.bind(provider);
			const streamFn: typeof providerStream = (requestModel, context, options) =>
				providerStream(requestModel, context, {
					...options,
					headers: mergeHeaders(getOpenCodeSessionHeaders(requestModel, options?.sessionId), options?.headers),
					identity: { userAgent: "detailed", version: VERSION, attribution: PI_ATTRIBUTION },
				});
			// D-7: CC joins the hook's line to the summary instructions; a manual /compact's own come first.
			const instructions = event.customInstructions
				? `${event.customInstructions}\n\n${customInstructions}`
				: customInstructions;
			try {
				const compaction = await compact(
					event.preparation,
					model,
					auth.apiKey,
					withoutDeletedHeaders(auth.headers),
					instructions,
					event.signal,
					undefined, // thinkingLevel: not one of D-7's named ctx sources
					streamFn,
					auth.env,
				);
				return { compaction };
			} catch (err) {
				// Same "fall back to the default path, one warning" contract D-7 states for the auth-failure case, extended to compact()'s own runtime failures.
				log(
					"warn",
					`taskflow: PreCompact compact() failed, falling back to default (${err instanceof Error ? err.message : String(err)})`,
				);
				return;
			}
		});
	}
}
