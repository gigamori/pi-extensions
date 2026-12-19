/**
 * Todolist extension factory — host-neutral active-driven todolist.
 *
 * 4-status linear model (draft → pending → in_progress → completed).
 *
 * Gate model:
 *   - tool_call gate: while any todo is in "draft", every non-todo_write tool
 *     call is blocked with a structured reason. todo_write itself passes so
 *     the agent can refine the draft list.
 *   - picker: fired at agent_end whenever the list contains a draft item.
 *     The host's choice (Execute / Refine / Save / Discard / Esc) drives the
 *     next state transition.
 *
 * Persistence:
 *   - Source of truth: latest tool_use block named "todo_write" in
 *     session.messages.
 *   - On session_start / session_tree: scan back, restore from latest payload.
 *   - Legacy customType "task-list" / "plan-mode" entries are silently ignored.
 *   - Legacy { text, completed } shaped payloads (pre-4-status) are NOT
 *     migrated; typebox validation rejects them and the controller starts
 *     from an empty list.
 *
 * Host integration:
 *   - All UI is delegated to the host via `options.ui.{inputFn,selectFn,confirmFn}`
 *     and `options.onSave`. The package itself contains no editor / OS bindings.
 */

import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	type ConfirmFn,
	type InputFn,
	type SaveContext,
	type SaveFn,
	type SelectFn,
	showTodolistPicker,
} from "./picker.js";
import {
	cleanupTodolistSession,
	getActiveTodolistController,
	setActiveTodolistController,
	type TodoItem,
	type TodoItemPayload,
	TodolistController,
	type TodolistState,
	type TodoOrigin,
	type TodoStatus,
} from "./state.js";
import { buildTodoWriteTool } from "./tool.js";

export const TODO_WRITE_TOOL_NAME = "todo_write";

/** customType of the marker persisted when the user discards the todolist (picker.ts onDiscard). */
const TODOLIST_DISCARD_CUSTOM_TYPE = "todolist-discard";

const DRAFT_GATE_REASON =
	"Todolist contains draft items awaiting user confirmation. Other tools are " +
	"blocked until the user confirms via the picker (Execute / Refine / Save / " +
	"Discard). Stop and wait for user input.";

// Re-export accessors used by the host for snapshot push.
export { cleanupTodolistSession, getTodolistState, setTodolistStateChangeCallback } from "./state.js";
export type { TodolistMode, TodolistProgress } from "./status-bar.js";
// Re-export status-bar progress builder for host webview wiring.
export { buildTodolistProgress } from "./status-bar.js";
// Re-export public types for host adapters.
export type { ConfirmFn, InputFn, SaveContext, SaveFn, SelectFn, TodoItem, TodolistState, TodoOrigin, TodoStatus };

/** Options accepted by `createTodolistExtension`. */
export interface CreateTodolistExtensionOptions {
	ui?: {
		inputFn?: InputFn;
		selectFn?: SelectFn;
		confirmFn?: ConfirmFn;
	};
	/**
	 * Save handler. When omitted, the picker does not present a "Save to file"
	 * choice (4-choice → 3-choice dynamic, see picker.ts).
	 */
	onSave?: SaveFn;
}

/**
 * Explicitly restore the active todolist from a list of messages.
 *
 * Used by host adapters after `switchSession` / `fork` / etc. to guarantee
 * that ctrl.todos is populated regardless of the timing of the session_start
 * / session_tree events. Safe to call multiple times — applyUpdate replaces
 * the todo list based on the payload and is idempotent for the same input.
 */
export function restoreActiveTodolist(messages: unknown[], sessionId?: string): void {
	const ctrl = getActiveTodolistController(sessionId);
	if (!ctrl) return;
	applyTodolistEvent(ctrl, findLatestTodolistEvent(messages));
}

/**
 * The latest todolist-affecting event folded out of a message list.
 *
 * todolist state is the fold of the todolist events in history. `apply` is a
 * todo_write (set); `cleared` is a discard (clear). Restore must honor BOTH —
 * honoring only todo_write made a discarded list resurrect on restore.
 */
type TodolistEvent = { kind: "apply"; todos: TodoItemPayload[]; origin: TodoOrigin } | { kind: "cleared" };

/**
 * Scan messages newest-first and return the first todolist event encountered.
 *
 * Array order is chronological, so the first hit from the tail is the latest
 * event:
 *   - discard marker (role:"custom", customType "todolist-discard") → cleared.
 *     It is pushed AFTER the todo_write it abandons, so a bare write→discard
 *     yields `cleared`.
 *   - todo_write toolCall → apply. A write issued AFTER a discard is later
 *     still, so write→discard→write correctly re-applies the new list.
 *   - nothing relevant → undefined.
 */
export function findLatestTodolistEvent(messages: unknown[]): TodolistEvent | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: string; customType?: string; content?: unknown };
		if (!m) continue;
		if (m.role === "custom" && m.customType === TODOLIST_DISCARD_CUSTOM_TYPE) {
			return { kind: "cleared" };
		}
		if (m.role !== "assistant") continue;
		const content = m.content;
		if (!Array.isArray(content)) continue;
		for (let j = content.length - 1; j >= 0; j--) {
			const block = content[j] as {
				type?: string;
				name?: string;
				arguments?: { todos?: TodoItemPayload[]; origin?: TodoOrigin };
			};
			if (block?.type === "toolCall" && block.name === TODO_WRITE_TOOL_NAME) {
				const todos = block.arguments?.todos;
				const origin = block.arguments?.origin;
				if (Array.isArray(todos) && (origin === "user_directed" || origin === "agent_internal")) {
					return { kind: "apply", todos, origin };
				}
			}
		}
	}
	return undefined;
}

/**
 * Fold a single todolist event onto a controller. `apply` replays the stored
 * payload in restore mode; `cleared` / no event empties the list.
 */
function applyTodolistEvent(ctrl: TodolistController, event: TodolistEvent | undefined): void {
	if (event?.kind === "apply") {
		try {
			ctrl.applyUpdate(event.todos, event.origin, { restore: true });
		} catch {
			// Defensive: if a stored payload somehow has duplicate ids, fall back to
			// an empty list rather than crashing the restore path.
			ctrl.clear();
		}
	} else {
		ctrl.clear();
	}
}

/** First user-message text content from the run, used as handoff topic seed. */
function findFirstUserText(messages: unknown[]): string | undefined {
	for (const m of messages) {
		const msg = m as { role?: string; content?: unknown };
		if (msg?.role !== "user") continue;
		const content = msg.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			const textBlock = content.find(
				(b: unknown) => typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
			) as { text?: string } | undefined;
			if (textBlock?.text) return textBlock.text;
		}
	}
	return undefined;
}

export function createTodolistExtension(options?: CreateTodolistExtensionOptions): ExtensionFactory {
	const inputFn = options?.ui?.inputFn;
	const selectFn = options?.ui?.selectFn;
	const confirmFn = options?.ui?.confirmFn;
	const onSave = options?.onSave;

	return (pi: ExtensionAPI) => {
		const ctrlMap = new Map<string, TodolistController>();

		const getOrCreateCtrl = (sid: string): TodolistController => {
			let ctrl = ctrlMap.get(sid);
			if (!ctrl) {
				ctrl = new TodolistController(pi);
				ctrlMap.set(sid, ctrl);
				// Register in the module-global active-controller map so host reads via
				// getTodolistState(sid) resolve to this live controller. Hosts that drive
				// sessions services-direct (e.g. pi-studio) may not fire the
				// session_start / session_tree events that restore() relies on, so
				// registering at creation guarantees the persistent todolist row and the
				// state-change push are wired regardless of lifecycle-event delivery.
				setActiveTodolistController(sid, ctrl);
			}
			return ctrl;
		};

		const firstUserMessageTextMap = new Map<string, string | undefined>();

		pi.registerTool(buildTodoWriteTool((sid) => getOrCreateCtrl(sid)));

		pi.on("agent_start", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			firstUserMessageTextMap.set(sid, undefined);
		});

		// ── Draft gate: block other tools while drafts await user confirmation ────
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName === TODO_WRITE_TOOL_NAME) return undefined;
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return undefined;
			const ctrl = ctrlMap.get(sid);
			if (!ctrl?.todos.some((t) => t.status === "draft")) return undefined;
			return { block: true, reason: DRAFT_GATE_REASON };
		});

		pi.on("turn_start", async (event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			// Capture first user message text in this run for topic seed.
			if (firstUserMessageTextMap.get(sid)) return;
			const msgs = (event as { messages?: unknown[] }).messages;
			if (!msgs) return;
			const text = findFirstUserText(msgs);
			if (text) firstUserMessageTextMap.set(sid, text);
		});

		pi.on("agent_end", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			const ctrl = ctrlMap.get(sid);
			if (!ctrl) return;
			// Clear any refine window that was not consumed by todo_write this turn.
			ctrl.clearRefineWindow();
			// Fire the picker whenever the list contains a draft item — independent
			// of which tool calls happened in this turn.
			if (!ctrl.todos.some((t) => t.status === "draft")) return;
			// Defer slightly so the tool_use entry is fully settled in session state.
			const capturedSid = sid;
			const capturedCtrl = ctrl;
			// Resolve the session label now from the *per-session* SessionManager —
			// not via pi.getSessionName(), which resolves through a shared,
			// last-writer-wins runtime in multi-tab hosts and can return another
			// tab's name. See pi-studio review finding L.
			const capturedLabel = ctx.sessionManager.getSessionName() ?? capturedSid.slice(0, 8);
			setTimeout(() => {
				showTodolistPicker({
					pi,
					ctrl: capturedCtrl,
					inputFn,
					selectFn,
					confirmFn,
					onSave,
					sessionLabel: capturedLabel,
					getTopicSeed: () => firstUserMessageTextMap.get(capturedSid),
				}).catch((err) => {
					console.warn("[todolist] picker error:", err);
				});
			}, 100);
		});

		// ── Restore on session_start / session_tree ───────────────────────────
		const restore = (ctx: { sessionManager: { getSessionId: () => string; getEntries: () => unknown[] } }) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			const ctrl = getOrCreateCtrl(sid);
			setActiveTodolistController(sid, ctrl);
			const entries = ctx.sessionManager.getEntries() as Array<{
				type?: string;
				customType?: string;
				message?: unknown;
			}>;
			const messages: unknown[] = [];
			for (const entry of entries) {
				if (entry?.type === "message" && entry.message) {
					messages.push(entry.message);
				} else if (entry?.type === "custom_message" && entry.customType === TODOLIST_DISCARD_CUSTOM_TYPE) {
					// Persisted discard marker — normalize to the in-memory appMessage
					// shape so findLatestTodolistEvent treats it as a `cleared` event.
					// Entry order is chronological, so it folds against todo_write
					// correctly (write→discard ⇒ cleared; write→discard→write ⇒ apply).
					messages.push({ role: "custom", customType: TODOLIST_DISCARD_CUSTOM_TYPE });
				}
			}
			applyTodolistEvent(ctrl, findLatestTodolistEvent(messages));
		};

		pi.on("session_start", async (_event, ctx) => {
			restore(ctx as never);
		});

		pi.on("session_tree", async (_event, ctx) => {
			restore(ctx as never);
		});

		pi.on("session_shutdown", async (_event, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			if (!sid) return;
			ctrlMap.delete(sid);
			cleanupTodolistSession(sid);
			firstUserMessageTextMap.delete(sid);
		});
	};
}
