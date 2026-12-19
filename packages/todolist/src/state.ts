/**
 * Todolist controller — singleton state holder for the todolist extension.
 *
 * 4-status linear model: draft → pending → in_progress → completed
 *
 * Owns:
 *   - todoItems: array of { id, text, status }
 *   - state-change callback for webview push
 *
 * Does NOT own:
 *   - persistence (handled via session.messages tool_use blocks)
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type TodoStatus = "draft" | "pending" | "in_progress" | "completed";
export type TodoOrigin = "user_directed" | "agent_internal";

export interface TodoItem {
	id: string;
	text: string;
	status: TodoStatus;
}

/** Item shape as it arrives in a payload from the LLM (status optional). */
export interface TodoItemPayload {
	id?: string;
	text: string;
	status?: TodoStatus;
}

export interface TodolistState {
	todos: TodoItem[];
	origin: TodoOrigin | null;
}

/** Thrown by `applyUpdate` when a payload contains duplicate ids (B-G1.5). */
export class DuplicateTodoIdError extends Error {
	constructor(public readonly duplicateId: string) {
		super(`duplicate todo id "${duplicateId}"`);
		this.name = "DuplicateTodoIdError";
	}
}

/** Thrown by `applyUpdate` when a draft item is absent from the payload without an open refine window. */
export class DraftDeletionBlockedError extends Error {
	constructor(public readonly draftId: string) {
		super(`draft item "${draftId}" cannot be removed without user approval via picker (refine/discard)`);
		this.name = "DraftDeletionBlockedError";
	}
}

/** SHA-256(text) → base36 → 先頭 8 文字 (B-G1.4). */
export function hashTextId(text: string): string {
	const hex = createHash("sha256").update(text).digest("hex");
	const b36 = BigInt(`0x${hex}`).toString(36);
	return b36.slice(0, 8).padStart(8, "0");
}

export class TodolistController {
	todos: TodoItem[] = [];
	lastOrigin: TodoOrigin | null = null;
	/** Set by picker onRefine; consumed (one-shot) by the next applyUpdate that removes a draft item. */
	refineWindowOpen = false;
	private onStateChange: (() => void) | undefined;

	constructor(readonly pi: ExtensionAPI) {}

	openRefineWindow(): void {
		this.refineWindowOpen = true;
	}

	clearRefineWindow(): void {
		this.refineWindowOpen = false;
	}

	/**
	 * Apply a payload as a wholesale list replacement with id-based merge.
	 *
	 * - Items missing from the payload are removed (state lost).
	 * - Items with an id matching an existing item: status preserved, text/status overwritten by payload.
	 * - New ids: initial status taken from payload.status; if absent, derived from origin
	 *   (user_directed → draft, agent_internal → pending).
	 * - Missing/empty id: filled in via hash(text) fallback (B-G1.4).
	 * - Duplicate ids within the same payload: throws DuplicateTodoIdError (B-G1.5).
	 *
	 * @param opts.restore When true, the new-item draft enforcement for
	 *   `user_directed` origin is skipped: payload status is preserved as-is
	 *   (or falls back to `defaultStatus` if absent). This is required for
	 *   restoring a session's todolist from history — every item appears
	 *   "new" against a fresh controller, and the latest payload may be
	 *   `user_directed` with all items advanced to `completed`/`in_progress`.
	 *   Without this opt, all items would be force-cast back to `draft`
	 *   on resume, losing the actual stored state.
	 */
	applyUpdate(payload: TodoItemPayload[], origin: TodoOrigin, opts?: { restore?: boolean }): void {
		const existingById = new Map(this.todos.map((t) => [t.id, t]));
		const seenIds = new Set<string>();
		const next: TodoItem[] = [];
		const defaultStatus: TodoStatus = origin === "user_directed" ? "draft" : "pending";
		const isRestore = opts?.restore === true;

		for (const p of payload) {
			const id = p.id && p.id.length > 0 ? p.id : hashTextId(p.text);
			if (seenIds.has(id)) {
				throw new DuplicateTodoIdError(id);
			}
			seenIds.add(id);

			const existing = existingById.get(id);
			let status: TodoStatus;
			if (existing) {
				// 既存 draft は payload では escalation 不可（origin 問わず）。
				// 唯一 `promoteDraftsToPending`（picker 経由）のみが draft → pending
				// を起こせる。これにより LLM が origin を agent_internal に切替て
				// payload status を明示しても draft gate を bypass できない。
				if (existing.status === "draft") {
					status = "draft";
				} else {
					status = p.status ?? existing.status;
				}
			} else if (isRestore) {
				// restore mode: 新規 item でも payload の status を尊重（fresh
				// controller への history 復元は draft 強制してはならない）。
				status = p.status ?? defaultStatus;
			} else {
				// 新規 id。user_directed origin は安全条件として必ず draft（LLM が
				// status を明示しても無視）。agent_internal は payload の status を
				// 尊重し、無ければ pending。
				status = origin === "user_directed" ? "draft" : (p.status ?? defaultStatus);
			}
			next.push({ id, text: p.text, status });
		}

		if (!isRestore) {
			for (const existing of this.todos) {
				if (existing.status === "draft" && !seenIds.has(existing.id)) {
					if (this.refineWindowOpen) {
						this.refineWindowOpen = false; // consume one-shot
						break;
					} else {
						throw new DraftDeletionBlockedError(existing.id);
					}
				}
			}
		}

		this.todos = next;
		this.lastOrigin = origin;
		this.notifyStateChange();
	}

	/** Bulk-transition all draft items to pending (used by picker "Execute now"). */
	promoteDraftsToPending(): void {
		let changed = false;
		this.todos = this.todos.map((t) => {
			if (t.status === "draft") {
				changed = true;
				return { ...t, status: "pending" as const };
			}
			return t;
		});
		if (changed) this.notifyStateChange();
	}

	clear(): void {
		this.todos = [];
		this.lastOrigin = null;
		this.notifyStateChange();
	}

	setStateChangeCallback(cb: () => void): void {
		this.onStateChange = cb;
	}

	getState(): TodolistState {
		return { todos: this.todos, origin: this.lastOrigin };
	}

	private notifyStateChange(): void {
		this.onStateChange?.();
	}
}

// ============================================================================
// Per-session accessor (used by chat-panel-provider for snapshot push)
// ============================================================================

const activeControllerMap = new Map<string, TodolistController>();
const stateChangeCallbackMap = new Map<string, () => void>();

export function setActiveTodolistController(sessionId: string, ctrl: TodolistController): void {
	activeControllerMap.set(sessionId, ctrl);
	// Re-apply a previously-registered state-change callback. The controller is
	// registered here by restore() (on session_start / session_tree), which may
	// run AFTER the host wired the callback via setTodolistStateChangeCallback
	// (chat-panel-provider activates the session, then restore registers the
	// controller). In that order the callback would otherwise never reach this
	// controller, so ctrl.clear()'s notifyStateChange() becomes a no-op and the
	// webview todolist row is not refreshed on discard. See handoff §10.2.
	const cb = stateChangeCallbackMap.get(sessionId);
	if (cb) ctrl.setStateChangeCallback(cb);
}

export function getActiveTodolistController(sessionId?: string): TodolistController | undefined {
	if (sessionId) return activeControllerMap.get(sessionId);
	const first = activeControllerMap.values().next();
	return first.done ? undefined : first.value;
}

export function getTodolistState(sessionId?: string): TodolistState {
	const ctrl = getActiveTodolistController(sessionId);
	return ctrl?.getState() ?? { todos: [], origin: null };
}

export function setTodolistStateChangeCallback(sessionId: string, cb: () => void): void {
	stateChangeCallbackMap.set(sessionId, cb);
	const ctrl = activeControllerMap.get(sessionId);
	ctrl?.setStateChangeCallback(cb);
	// Fire once after wiring so the webview can pick up state populated by
	// session_start / session_tree handlers that may have run before the
	// callback was attached (e.g. on /resume or /fork).
	cb();
}

export function cleanupTodolistSession(sessionId: string): void {
	activeControllerMap.delete(sessionId);
	stateChangeCallbackMap.delete(sessionId);
}

// ============================================================================
// Derived-state helpers (4-status)
// ============================================================================

export function hasDraft(s: TodolistState): boolean {
	return s.todos.some((t) => t.status === "draft");
}

export function isExecuting(s: TodolistState): boolean {
	if (s.todos.length === 0) return false;
	const allDone = s.todos.every((t) => t.status === "completed");
	if (allDone) return false;
	return s.todos.some((t) => t.status === "pending" || t.status === "in_progress");
}

export function isAllDone(s: TodolistState): boolean {
	return s.todos.length > 0 && s.todos.every((t) => t.status === "completed");
}

export function isEmpty(s: TodolistState): boolean {
	return s.todos.length === 0;
}
