/**
 * Todolist progress snapshot builder for the webview status bar.
 *
 * Mode is derived from the highest-priority status currently present
 * (precedence: draft > in_progress > pending > completed). "off" is
 * reserved for the empty-list case, which the webview hides.
 */

import type { TodolistState, TodoOrigin } from "./state.js";

export type TodolistMode = "off" | "draft" | "pending" | "in_progress" | "completed";

export interface TodolistProgress {
	mode: TodolistMode;
	origin: TodoOrigin | null;
	completed: number;
	total: number;
	/** "[x] foo" / "[ ] bar" lines. Only completed items get [x]. */
	steps: string[];
}

export function buildTodolistProgress(state: TodolistState): TodolistProgress {
	const total = state.todos.length;
	if (total === 0) {
		return { mode: "off", origin: state.origin, completed: 0, total: 0, steps: [] };
	}
	const completed = state.todos.filter((t) => t.status === "completed").length;
	const hasDraft = state.todos.some((t) => t.status === "draft");
	const hasInProgress = state.todos.some((t) => t.status === "in_progress");
	const hasPending = state.todos.some((t) => t.status === "pending");
	let mode: TodolistMode;
	if (hasDraft) {
		mode = "draft";
	} else if (hasInProgress) {
		mode = "in_progress";
	} else if (hasPending) {
		mode = "pending";
	} else {
		mode = "completed";
	}
	const steps = state.todos.map((t) => `[${t.status === "completed" ? "x" : " "}] ${t.text}`);
	return { mode, origin: state.origin, completed, total, steps };
}
