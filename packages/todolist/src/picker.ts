/**
 * Todolist picker — fired at agent_end whenever drafts remain.
 *
 * Choices (B-G3) — dynamically constructed based on which delegates the host
 * provides:
 *   - Execute now: bulk-promote all draft → pending, send "Execute the
 *     todolist..." next-turn message. Always present.
 *   - Refine: open input box (via `inputFn` delegate). Suppressed when
 *     `inputFn` is undefined.
 *   - Save to file: build markdown body and hand off to `onSave` delegate.
 *     Suppressed when `onSave` is undefined.
 *   - Discard: confirm dialog (via `confirmFn` delegate) → clear todolist,
 *     send "Todolist discarded..." Suppressed when `confirmFn` is undefined
 *     (avoids data-loss without a confirmation surface).
 *
 * If `selectFn` is undefined the picker has no surface to present any choice
 * on, so `showTodolistPicker` returns immediately as a no-op.
 *
 * Esc / cancel = stay (no-op). Drafts remain, the next tool call is blocked
 * by the draft gate until the user takes an action.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildTodolistMarkdown, formatDate, slugifyTopic } from "./handoff.js";
import type { TodoItem, TodolistController } from "./state.js";

export type ChoiceId = "execute" | "refine" | "save" | "discard";

export type SelectFn = (
	pickerId: string,
	title: string,
	items: { id: string; label: string; description?: string }[],
) => Promise<string | null>;

export type InputFn = (message: string, placeholder?: string) => Promise<string | null>;

export type ConfirmFn = (message: string, buttons: string[]) => Promise<string | null>;

/** Context handed to the host's `onSave` delegate. */
export interface SaveContext {
	todos: TodoItem[];
	topic: string;
	/** YYYY-MM-DD in local time. */
	date: string;
	/** Suggested filename (e.g. "<date>_todolist-<slug>.md"). */
	defaultFilename: string;
	/** Pre-built markdown body for the file. */
	markdown: string;
}

/** Save delegate. The host owns dialog presentation and file I/O. */
export type SaveFn = (ctx: SaveContext) => Promise<{ saved: boolean; path?: string }>;

export interface PickerDeps {
	pi: ExtensionAPI;
	ctrl: TodolistController;
	inputFn?: InputFn;
	selectFn?: SelectFn;
	confirmFn?: ConfirmFn;
	onSave?: SaveFn;
	/**
	 * Pre-resolved session label (the inner text of the `[...]` prefix, i.e. the
	 * session name or an id fallback). The host should capture this from the
	 * *per-session* SessionManager at fire time. Preferred over
	 * `pi.getSessionName()` because in multi-tab hosts (e.g. pi-studio)
	 * `pi.getSessionName()` resolves via a shared, last-writer-wins runtime and
	 * may return another tab's name or `undefined`. See pi-studio review finding L.
	 */
	sessionLabel?: string;
	/**
	 * Topic seed for handoff filename. The picker uses this when present;
	 * falls back to todos[0].text or "todolist".
	 */
	getTopicSeed: () => string | undefined;
}

export async function showTodolistPicker(deps: PickerDeps): Promise<void> {
	const { pi, ctrl, inputFn, selectFn, confirmFn, onSave } = deps;

	// Without selectFn we have no host surface to present any choice on.
	if (!selectFn) return;

	// Dynamic choice construction: include only choices whose required
	// delegate is available. Execute is always available.
	const choices: { id: ChoiceId; label: string }[] = [{ id: "execute", label: "Execute now" }];
	if (inputFn) choices.push({ id: "refine", label: "Refine" });
	if (onSave) choices.push({ id: "save", label: "Save to file" });
	if (confirmFn) choices.push({ id: "discard", label: "Discard" });

	// Prefix dialogs with a session identifier so they are attributable per
	// session in multi-tab hosts (e.g. pi-studio). Prefer the host-provided
	// sessionLabel (resolved from the per-session SessionManager) over
	// pi.getSessionName(), which is shared/last-writer-wins in multi-tab hosts.
	// See pi-studio review finding L.
	const label = deps.sessionLabel ?? pi.getSessionName();
	const tag = label ? `[${label}] ` : "";

	const pickedId = (await selectFn(
		"todolist-action",
		`${tag}Todolist (${ctrl.todos.length} items) — what next?`,
		choices.map((c) => ({ id: c.id, label: c.label })),
	)) as ChoiceId | null;
	if (!pickedId) return; // Esc / cancel = stay (no-op)

	switch (pickedId) {
		case "execute":
			await onExecute(pi, ctrl);
			return;
		case "refine":
			if (inputFn) await onRefine(pi, ctrl, inputFn, tag);
			return;
		case "save":
			if (onSave) await onSaveAction(deps, onSave);
			return;
		case "discard":
			if (confirmFn) await onDiscard(pi, ctrl, confirmFn, tag);
			return;
	}
}

async function onExecute(pi: ExtensionAPI, ctrl: TodolistController): Promise<void> {
	// Bulk-promote all drafts to pending so the draft gate releases.
	ctrl.promoteDraftsToPending();
	// The first pending item drives the next turn message.
	const firstPending = ctrl.todos.find((t) => t.status === "pending");
	const firstStep = firstPending?.text ?? ctrl.todos[0]?.text;
	pi.sendMessage(
		{
			customType: "todolist-execute",
			content: firstStep ? `Execute the todolist. Start with: ${firstStep}` : "Execute the todolist.",
			display: true,
		},
		{ triggerTurn: true },
	);
}

async function onRefine(pi: ExtensionAPI, ctrl: TodolistController, inputFn: InputFn, tag: string): Promise<void> {
	const refinement = await inputFn(`${tag}Refine the todolist`, "e.g. Replace step 3 with ...");
	if (!refinement?.trim()) return;
	ctrl.openRefineWindow();
	pi.sendMessage(
		{
			customType: "todolist-refine",
			content: `Refine the todolist based on this feedback: ${refinement}`,
			display: true,
		},
		{ triggerTurn: true },
	);
}

async function onSaveAction(deps: PickerDeps, onSave: SaveFn): Promise<void> {
	const { ctrl, getTopicSeed } = deps;
	const seed = getTopicSeed() ?? ctrl.todos[0]?.text ?? "todolist";
	const slug = slugifyTopic(seed);
	const dateStr = formatDate();
	const defaultFilename = `${dateStr}_todolist-${slug}.md`;
	const markdown = buildTodolistMarkdown({
		topic: seed,
		dateStr,
		todos: ctrl.todos,
	});

	// The host's SaveFn implementation owns dialog presentation, file write,
	// and any post-save UI feedback. We do not send a follow-up message here.
	await onSave({
		todos: ctrl.todos,
		topic: seed,
		date: dateStr,
		defaultFilename,
		markdown,
	});
}

async function onDiscard(pi: ExtensionAPI, ctrl: TodolistController, confirmFn: ConfirmFn, tag: string): Promise<void> {
	const message = `${tag}Discard all ${ctrl.todos.length} todolist items? This cannot be undone.`;
	const choice = await confirmFn(message, ["Discard", "Cancel"]);
	if (choice !== "Discard") return;

	ctrl.clear();
	pi.sendMessage(
		{
			customType: "todolist-discard",
			content: "Todolist discarded — abandoning this approach.",
			display: true,
		},
		{ triggerTurn: false },
	);
}
