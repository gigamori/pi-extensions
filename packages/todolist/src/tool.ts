/**
 * todo_write tool definition.
 *
 * 4-status linear model: draft → pending → in_progress → completed.
 * Payload carries a per-call "origin" that decides the initial status of
 * NEW items only (existing items keep their status).
 *
 * Identity is id-based (B-G1). Items with missing/empty id are recovered via
 * hash(text) fallback in the controller.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { DraftDeletionBlockedError, DuplicateTodoIdError, type TodolistController } from "./state.js";

const TODO_WRITE_DESCRIPTION = `
Update the working todo list. Send the FULL updated array each call:
items missing are removed (state lost), items whose id matches an existing
item update that item, and new ids add new items. Use session-stable ids
(free-form string, unique within the list); reuse the same id when
updating the same task.

Each item has { id, text, status }. The payload also declares "origin"
which sets the initial status of NEW items only — existing items retain
their status.

Status:
- "draft": awaiting user confirmation. DO NOT modify or remove without
  the user approving. Items in "draft" block other tool calls until
  confirmed. Draft items may only be removed via the picker (Refine or
  Discard) — omitting a draft item from the payload is rejected.
- "pending": approved, ready to execute.
- "in_progress": currently executing.
- "completed": done. Mark only after the work is actually finished.

Origin (decide by WHO requested the planning, not by the topic):
- "user_directed": the user's message explicitly asks you to plan, list,
  outline, or break down tasks (e.g. "plan this out", "make a todo
  list", "計画して", "リスト化して", "計画を立てて"). New items start
  in "draft". Use this even when the topic itself (refactor, migration,
  cleanup, etc.) sounds like execution work — what matters is that the
  user asked for a plan, not the subject of the plan.
- "agent_internal": you, on your own initiative, decided to track
  multi-step work you are about to execute, without the user asking for
  a plan (e.g. you broke a feature request into subtasks before
  starting). New items start in "pending".
- If a call mixes both kinds of items, declare "user_directed".

Example:
  {
    "origin": "agent_internal",
    "todos": [
      { "id": "fix-auth", "text": "Fix auth bug", "status": "pending" }
    ]
  }

Skip for trivial single-step requests.
`.trim();

const todoStatus = Type.Union([
	Type.Literal("draft"),
	Type.Literal("pending"),
	Type.Literal("in_progress"),
	Type.Literal("completed"),
]);

const todoOrigin = Type.Union([Type.Literal("user_directed"), Type.Literal("agent_internal")]);

const todoWriteParams = Type.Object({
	origin: todoOrigin,
	todos: Type.Array(
		Type.Object({
			id: Type.String({ minLength: 1 }),
			text: Type.String({ minLength: 1 }),
			status: todoStatus,
		}),
	),
});

export type TodoWriteParams = Static<typeof todoWriteParams>;

export function buildTodoWriteTool(
	ctrlResolver: (sessionId: string) => TodolistController,
): ToolDefinition<typeof todoWriteParams, undefined> {
	return {
		name: "todo_write",
		label: "Update todo list",
		description: TODO_WRITE_DESCRIPTION,
		parameters: todoWriteParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<undefined>> {
			const sid = ctx.sessionManager.getSessionId();
			const ctrl = ctrlResolver(sid);
			try {
				ctrl.applyUpdate(params.todos, params.origin);
			} catch (e) {
				if (e instanceof DuplicateTodoIdError) {
					throw new Error(
						`todo_write rejected: duplicate id "${e.duplicateId}" detected in todos array. ` +
							`Each item must have a unique id within a single payload. Resend with corrected ids.`,
					);
				}
				if (e instanceof DraftDeletionBlockedError) {
					throw new Error(
						`todo_write rejected: draft item "${e.draftId}" was removed without user approval. ` +
							`Draft items may only be removed via the picker (Refine or Discard). ` +
							`Resend the full list including all draft items.`,
					);
				}
				throw e;
			}
			const total = ctrl.todos.length;
			const completed = ctrl.todos.filter((t) => t.status === "completed").length;
			const draft = ctrl.todos.filter((t) => t.status === "draft").length;
			const pending = ctrl.todos.filter((t) => t.status === "pending").length;
			const inProgress = ctrl.todos.filter((t) => t.status === "in_progress").length;
			return {
				content: [
					{
						type: "text",
						text:
							`Updated todo list: ${total} items ` +
							`(draft=${draft}, pending=${pending}, in_progress=${inProgress}, completed=${completed})`,
					},
				],
				details: undefined,
			};
		},
	};
}
