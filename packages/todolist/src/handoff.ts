/**
 * Todolist handoff helpers.
 *
 * Pure helpers used by the picker for "Save to file":
 *   - slugifyTopic: derive a safe filename slug from free text
 *   - formatDate:   YYYY-MM-DD in local time
 *   - buildTodolistMarkdown: render the list as a markdown checklist
 *
 * Path selection and file writing are owned by the host via the `onSave`
 * delegate (see picker.ts). This module is host-neutral.
 */

import type { TodoItem } from "./state.js";

// ============================================================================
// String helpers
// ============================================================================

export function slugifyTopic(text: string, maxLen: number = 40, fallback: string = "todolist"): string {
	const ascii = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	const trimmed = ascii.slice(0, maxLen).replace(/-+$/g, "");
	return trimmed.length > 0 ? trimmed : fallback;
}

/** YYYY-MM-DD in local time. */
export function formatDate(d: Date = new Date()): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

// ============================================================================
// Markdown rendering
// ============================================================================

export interface BuildTodolistMarkdownOpts {
	topic: string;
	dateStr: string;
	todos: TodoItem[];
	sessionId?: string;
}

export function buildTodolistMarkdown(opts: BuildTodolistMarkdownOpts): string {
	const { topic, dateStr, todos, sessionId } = opts;
	const lines: string[] = [];
	lines.push(`# Todolist: ${topic}`);
	lines.push("");
	lines.push(`- Created: ${dateStr}`);
	if (sessionId) lines.push(`- Origin session: ${sessionId}`);
	lines.push("");
	lines.push("## Tasks");
	lines.push("");
	if (todos.length === 0) {
		lines.push("(empty)");
	} else {
		todos.forEach((t, i) => {
			lines.push(`${i + 1}. [${t.status === "completed" ? "x" : " "}] ${t.text}`);
		});
	}
	lines.push("");
	return lines.join("\n");
}
