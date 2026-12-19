import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { findLatestTodolistEvent } from "./index.js";
import {
	cleanupTodolistSession,
	DraftDeletionBlockedError,
	DuplicateTodoIdError,
	getActiveTodolistController,
	hasDraft,
	hashTextId,
	isAllDone,
	isEmpty,
	isExecuting,
	setActiveTodolistController,
	setTodolistStateChangeCallback,
	TodolistController,
} from "./state.js";

const stubPi = {} as unknown as ExtensionAPI;

describe("hashTextId", () => {
	it("returns an 8-char base36 string", () => {
		expect(hashTextId("Hello world")).toMatch(/^[0-9a-z]{8}$/);
	});

	it("is deterministic for the same text", () => {
		expect(hashTextId("foo")).toBe(hashTextId("foo"));
	});

	it("differs for different texts", () => {
		expect(hashTextId("foo")).not.toBe(hashTextId("bar"));
	});
});

describe("TodolistController.applyUpdate", () => {
	let ctrl: TodolistController;

	beforeEach(() => {
		ctrl = new TodolistController(stubPi);
	});

	it("inserts new items with origin=agent_internal → status=pending", () => {
		ctrl.applyUpdate(
			[
				{ id: "a", text: "task A" },
				{ id: "b", text: "task B" },
			],
			"agent_internal",
		);
		expect(ctrl.todos).toEqual([
			{ id: "a", text: "task A", status: "pending" },
			{ id: "b", text: "task B", status: "pending" },
		]);
	});

	it("inserts new items with origin=user_directed → status=draft", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
	});

	it("respects payload status for new items in agent_internal origin", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "in_progress" }], "agent_internal");
		expect(ctrl.todos[0]?.status).toBe("in_progress");
	});

	it("forces draft for new items in user_directed origin regardless of payload status (B2)", () => {
		ctrl.applyUpdate(
			[
				{ id: "a", text: "task A", status: "pending" },
				{ id: "b", text: "task B", status: "in_progress" },
				{ id: "c", text: "task C", status: "completed" },
				{ id: "d", text: "task D" },
			],
			"user_directed",
		);
		expect(ctrl.todos.map((t) => t.status)).toEqual(["draft", "draft", "draft", "draft"]);
	});

	it("forbids draft escalation via payload status in user_directed origin (B2)", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "pending" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "in_progress" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
	});

	it("restore mode preserves payload status for new items in user_directed origin", () => {
		ctrl.applyUpdate(
			[
				{ id: "a", text: "task A", status: "completed" },
				{ id: "b", text: "task B", status: "in_progress" },
				{ id: "c", text: "task C", status: "pending" },
			],
			"user_directed",
			{ restore: true },
		);
		expect(
			ctrl.todos.map((t) => t.status),
			"restore mode keeps the payload status; without it a replayed history is force-cast back to draft and the stored state is lost",
		).toEqual(["completed", "in_progress", "pending"]);
	});

	it("restore mode falls back to defaultStatus when payload status is absent", () => {
		ctrl.applyUpdate([{ id: "a", text: "no status" }], "user_directed", { restore: true });
		expect(ctrl.todos[0]?.status, "user_directed falls back to draft when the payload carries no status").toBe(
			"draft",
		);
	});

	it("restore mode does not change existing-item escalation rule (still forbids draft escalation)", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "completed" }], "user_directed", {
			restore: true,
		});
		expect(
			ctrl.todos[0]?.status,
			"restore mode does not relax the existing-item rule: a draft still cannot be escalated",
		).toBe("draft");
	});

	it("forbids draft escalation via payload status regardless of origin (B2 v2)", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "pending" }], "agent_internal");
		expect(ctrl.todos[0]?.status, "switching origin to agent_internal must not let a draft escalate").toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "in_progress" }], "agent_internal");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "completed" }], "agent_internal");
		expect(ctrl.todos[0]?.status).toBe("draft");
		ctrl.promoteDraftsToPending();
		expect(ctrl.todos[0]?.status, "promoteDraftsToPending is the only path that may transition a draft").toBe(
			"pending",
		);
	});

	it("preserves existing status when re-update payload omits status (Scenario 7-1)", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "pending" }], "agent_internal");
		ctrl.applyUpdate([{ id: "a", text: "task A revised" }], "agent_internal");
		expect(ctrl.todos[0]).toEqual({
			id: "a",
			text: "task A revised",
			status: "pending",
		});
	});

	it("applies payload status as a transition for an existing id", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "pending" }], "agent_internal");
		ctrl.applyUpdate([{ id: "a", text: "task A", status: "in_progress" }], "agent_internal");
		expect(ctrl.todos[0]?.status).toBe("in_progress");
	});

	it("treats different ids as separate tasks even when text matches (Scenario 7-2)", () => {
		ctrl.applyUpdate([{ id: "a", text: "shared text", status: "in_progress" }], "agent_internal");
		ctrl.applyUpdate(
			[
				{ id: "a", text: "shared text" },
				{ id: "b", text: "shared text" },
			],
			"agent_internal",
		);
		expect(ctrl.todos).toEqual([
			{ id: "a", text: "shared text", status: "in_progress" },
			{ id: "b", text: "shared text", status: "pending" },
		]);
	});

	it("removes items that are missing from a new payload", () => {
		ctrl.applyUpdate(
			[
				{ id: "a", text: "task A", status: "pending" },
				{ id: "b", text: "task B", status: "pending" },
			],
			"agent_internal",
		);
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "agent_internal");
		expect(ctrl.todos.length).toBe(1);
		expect(ctrl.todos[0]?.id).toBe("a");
	});

	it("falls back to hashTextId for missing or empty id (B-G1.4)", () => {
		ctrl.applyUpdate([{ text: "fallback A" }, { id: "", text: "fallback B" }], "agent_internal");
		expect(ctrl.todos[0]?.id).toBe(hashTextId("fallback A"));
		expect(ctrl.todos[1]?.id).toBe(hashTextId("fallback B"));
	});

	it("throws DuplicateTodoIdError on duplicate ids in a single payload (Scenario 8-1)", () => {
		expect(() =>
			ctrl.applyUpdate(
				[
					{ id: "dup", text: "first" },
					{ id: "dup", text: "second" },
				],
				"agent_internal",
			),
		).toThrow(DuplicateTodoIdError);
	});

	it("DuplicateTodoIdError carries the duplicate id", () => {
		let caught: unknown;
		try {
			ctrl.applyUpdate(
				[
					{ id: "dup", text: "first" },
					{ id: "dup", text: "second" },
				],
				"agent_internal",
			);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(DuplicateTodoIdError);
		expect((caught as DuplicateTodoIdError).duplicateId).toBe("dup");
	});

	it("hashTextId fallback collides → DuplicateTodoIdError when id is missing on identical texts", () => {
		expect(() => ctrl.applyUpdate([{ text: "same text" }, { text: "same text" }], "agent_internal")).toThrow(
			DuplicateTodoIdError,
		);
	});

	it("rejects payload that omits an existing draft item without a refine window (deletion enforce)", () => {
		ctrl.applyUpdate([{ id: "a", text: "task A" }], "user_directed");
		expect(ctrl.todos[0]?.status).toBe("draft");
		expect(() => ctrl.applyUpdate([{ id: "b", text: "task B" }], "agent_internal")).toThrow(
			DraftDeletionBlockedError,
		);
	});

	it("DraftDeletionBlockedError carries the missing draft id", () => {
		ctrl.applyUpdate([{ id: "d1", text: "draft task" }], "user_directed");
		let caught: unknown;
		try {
			ctrl.applyUpdate([{ id: "other", text: "other" }], "agent_internal");
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(DraftDeletionBlockedError);
		expect((caught as DraftDeletionBlockedError).draftId).toBe("d1");
	});

	it("allows draft deletion and consumes refine window (one-shot)", () => {
		ctrl.applyUpdate(
			[
				{ id: "a", text: "task A" },
				{ id: "b", text: "task B" },
			],
			"user_directed",
		);
		expect(ctrl.todos.map((t) => t.status)).toEqual(["draft", "draft"]);
		ctrl.openRefineWindow();
		ctrl.applyUpdate([{ id: "a", text: "task A revised" }], "user_directed");
		expect(ctrl.todos, "an open refine window permits deleting a draft by omitting it from the payload").toEqual([
			{ id: "a", text: "task A revised", status: "draft" },
		]);
		expect(ctrl.refineWindowOpen, "the refine window is single-use and closes after one payload").toBe(false);
		expect(() => ctrl.applyUpdate([{ id: "c", text: "task C" }], "user_directed")).toThrow(DraftDeletionBlockedError);
	});

	it("restore mode allows draft items to be absent from payload (no DraftDeletionBlockedError)", () => {
		ctrl.applyUpdate([{ id: "x", text: "draft x" }], "user_directed");
		expect(
			() => ctrl.applyUpdate([{ id: "y", text: "not x" }], "user_directed", { restore: true }),
			"restore mode skips the deletion check so replaying a history whose drafts were later discarded does not throw",
		).not.toThrow();
	});

	it("hash-fallback draft id is detected as missing when absent from payload (B-G1.4 + deletion enforce)", () => {
		ctrl.applyUpdate([{ text: "implicit id task" }], "user_directed");
		const expectedId = hashTextId("implicit id task");
		expect(ctrl.todos[0]?.id).toBe(expectedId);
		expect(ctrl.todos[0]?.status).toBe("draft");
		expect(
			() => ctrl.applyUpdate([{ id: "other", text: "other" }], "agent_internal"),
			"a draft whose id came from the text hash is still detected as missing",
		).toThrow(DraftDeletionBlockedError);
	});

	it("updates lastOrigin on every applyUpdate", () => {
		expect(ctrl.lastOrigin).toBeNull();
		ctrl.applyUpdate([{ id: "a", text: "t" }], "agent_internal");
		expect(ctrl.lastOrigin).toBe("agent_internal");
		ctrl.applyUpdate([{ id: "a", text: "t" }], "user_directed");
		expect(ctrl.lastOrigin).toBe("user_directed");
	});

	it("getState returns todos and origin", () => {
		ctrl.applyUpdate([{ id: "a", text: "t" }], "user_directed");
		expect(ctrl.getState()).toEqual({
			todos: [{ id: "a", text: "t", status: "draft" }],
			origin: "user_directed",
		});
	});
});

describe("TodolistController.clear", () => {
	it("empties todos and resets lastOrigin", () => {
		const ctrl = new TodolistController(stubPi);
		ctrl.applyUpdate([{ id: "a", text: "t" }], "user_directed");
		ctrl.clear();
		expect(ctrl.todos).toEqual([]);
		expect(ctrl.lastOrigin).toBeNull();
	});
});

describe("TodolistController.promoteDraftsToPending", () => {
	it("transitions all draft items to pending and preserves other statuses", () => {
		const ctrl = new TodolistController(stubPi);
		ctrl.applyUpdate(
			[
				{ id: "a", text: "draft1", status: "draft" },
				{ id: "b", text: "active", status: "in_progress" },
				{ id: "c", text: "draft2", status: "draft" },
				{ id: "d", text: "done", status: "completed" },
			],
			"agent_internal",
		);
		ctrl.promoteDraftsToPending();
		expect(ctrl.todos.map((t) => t.status)).toEqual(["pending", "in_progress", "pending", "completed"]);
	});
});

describe("findLatestTodolistEvent", () => {
	const writeMsg = (todos: Array<{ id: string; text: string }>, origin = "agent_internal") => ({
		role: "assistant",
		content: [{ type: "toolCall", name: "todo_write", arguments: { todos, origin } }],
	});
	const discardMsg = () => ({ role: "custom", customType: "todolist-discard" });

	it("write → discard ⇒ cleared", () => {
		const messages = [writeMsg([{ id: "a", text: "task A" }]), discardMsg()];
		expect(findLatestTodolistEvent(messages)).toEqual({ kind: "cleared" });
	});

	it("write → discard → write ⇒ apply (the new list)", () => {
		const messages = [
			writeMsg([{ id: "a", text: "task A" }]),
			discardMsg(),
			writeMsg([{ id: "b", text: "task B" }], "user_directed"),
		];
		expect(findLatestTodolistEvent(messages)).toEqual({
			kind: "apply",
			todos: [{ id: "b", text: "task B" }],
			origin: "user_directed",
		});
	});

	it("write only ⇒ apply", () => {
		const messages = [writeMsg([{ id: "a", text: "task A" }])];
		expect(findLatestTodolistEvent(messages)).toEqual({
			kind: "apply",
			todos: [{ id: "a", text: "task A" }],
			origin: "agent_internal",
		});
	});

	it("empty / unrelated ⇒ undefined", () => {
		expect(findLatestTodolistEvent([])).toBeUndefined();
		expect(
			findLatestTodolistEvent([
				{ role: "user", content: "hello" },
				{ role: "assistant", content: [{ type: "text", text: "hi" }] },
			]),
		).toBeUndefined();
	});
});

describe("per-session state-change callback wiring", () => {
	it("order A: callback registered AFTER the controller fires on clear", () => {
		const sid = "wire-A";
		let fired = 0;
		const ctrl = new TodolistController(stubPi);
		setActiveTodolistController(sid, ctrl);
		setTodolistStateChangeCallback(sid, () => {
			fired++;
		});
		fired = 0;
		ctrl.clear();
		expect(fired).toBeGreaterThan(0);
		cleanupTodolistSession(sid);
	});

	it("order B: callback registered BEFORE the controller still fires on clear (regression)", () => {
		const sid = "wire-B";
		let fired = 0;
		setTodolistStateChangeCallback(sid, () => {
			fired++;
		});
		const ctrl = new TodolistController(stubPi);
		setActiveTodolistController(sid, ctrl);
		fired = 0;
		ctrl.clear();
		expect(fired).toBeGreaterThan(0);
		cleanupTodolistSession(sid);
	});

	it("cleanupTodolistSession clears wiring so a later controller does not inherit a stale callback", () => {
		const sid = "wire-cleanup";
		let fired = 0;
		setTodolistStateChangeCallback(sid, () => {
			fired++;
		});
		cleanupTodolistSession(sid);
		const ctrl = new TodolistController(stubPi);
		setActiveTodolistController(sid, ctrl);
		fired = 0;
		ctrl.clear();
		expect(fired).toBe(0);
		expect(getActiveTodolistController(sid)).toBe(ctrl);
		cleanupTodolistSession(sid);
	});
});

describe("Derived helpers", () => {
	it("isEmpty true on empty list", () => {
		expect(isEmpty({ todos: [], origin: null })).toBe(true);
	});

	it("hasDraft true when any draft exists", () => {
		expect(
			hasDraft({
				todos: [{ id: "a", text: "t", status: "draft" }],
				origin: null,
			}),
		).toBe(true);
	});

	it("isExecuting true when pending exists and not all completed", () => {
		expect(
			isExecuting({
				todos: [{ id: "a", text: "t", status: "pending" }],
				origin: null,
			}),
		).toBe(true);
	});

	it("isExecuting false when all completed", () => {
		expect(
			isExecuting({
				todos: [{ id: "a", text: "t", status: "completed" }],
				origin: null,
			}),
		).toBe(false);
	});

	it("isAllDone true only when all completed", () => {
		expect(
			isAllDone({
				todos: [{ id: "a", text: "t", status: "completed" }],
				origin: null,
			}),
		).toBe(true);
		expect(
			isAllDone({
				todos: [
					{ id: "a", text: "t", status: "completed" },
					{ id: "b", text: "t", status: "pending" },
				],
				origin: null,
			}),
		).toBe(false);
	});
});
