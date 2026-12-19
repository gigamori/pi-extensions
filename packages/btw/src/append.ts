/**
 * btw append: put the question and the answer into the CURRENT session, as a
 * user message and an assistant message.
 *
 * An extension cannot write to the live session (`ctx.sessionManager` is
 * read-only), and a custom message would reach the model as a user message and
 * be missed by compaction and tree summaries. So, as `fork.ts` does, a SEPARATE
 * `SessionManager` opens the parent file, positions on the live leaf, and
 * appends two ordinary message entries; `ctx.switchSession` then opens the same
 * file again so the live session reads them back. Every path (the model's
 * context, compaction, `/tree` summaries, resume) then sees a real assistant
 * message.
 *
 * Only the answer text is kept: no thinking, no tool calls or results. The
 * assistant message names the main session's model (`ctx.model`) — pi restores
 * the model from the last assistant message when a session is opened — and
 * carries an all-zero usage, which the context estimate skips. The side
 * question's own consumption is not on this message: btw records it in the
 * parent as usage entries before the append (`btw.ts`), so it counts once.
 *
 * Collision: the append runs after the session is idle and btw adds no wait of
 * its own before the switch. The host reads the file again only after its own
 * wait (pi awaits the `session_before_switch` handlers; pi-studio waits for its
 * services chain), so a live write in that gap becomes the leaf and leaves the
 * two messages off the active branch. That case is not handled. Like
 * `fork.ts`, `ctx` is stale once the switch succeeds and must not be touched
 * then.
 */

import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";

const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Append the question and the answer to the live session's file and re-open it.
 * Never throws; every failure is reported through `ctx.ui.notify` (best-effort,
 * since `ctx` can be stale). Nothing is written unless every guard passes.
 */
export async function appendBtwTurn(
	ctx: ExtensionCommandContext,
	question: string,
	answer: string,
	timestamp: number,
): Promise<void> {
	// Best-effort: notify throws once ctx is stale (after a successful switch).
	const tryNotify = (msg: string, level: "info" | "warning"): void => {
		try {
			ctx.ui.notify(msg, level);
		} catch {
			// ctx stale — nothing more to surface.
		}
	};

	if (!ctx.hasUI) {
		tryNotify("/btw: append needs an interactive session", "warning");
		return;
	}
	const model = ctx.model;
	if (!model || !answer) {
		tryNotify("/btw: no finished answer to append", "warning");
		return;
	}

	try {
		// Wait for the main turn to end, then re-check: waitForIdle can be weaker
		// than isIdle (it waits only for the active run).
		await ctx.waitForIdle();

		const parentFile = ctx.sessionManager.getSessionFile();
		const sessionDir = ctx.sessionManager.getSessionDir();
		const leaf = ctx.sessionManager.getLeafId();
		if (!parentFile || !leaf) {
			tryNotify("/btw: append needs a persisted session with at least one entry", "warning");
			return;
		}
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			tryNotify("/btw: session busy, not appended", "warning");
			return;
		}

		const writer = SessionManager.open(parentFile, sessionDir);
		writer.branch(leaf);
		const userMessage: UserMessage = {
			role: "user",
			content: [{ type: "text", text: question }],
			timestamp,
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: answer }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: timestamp + 1,
		};
		writer.appendMessage(userMessage);
		writer.appendMessage(assistantMessage);

		// No await of ours between the writes and the switch; the host's own wait is not covered (see the header).
		const result = await ctx.switchSession(parentFile);
		if (result.cancelled) {
			tryNotify("/btw: the answer was appended to the session file, but the switch was cancelled", "warning");
		}
		// Success: ctx is stale now. Do not touch it.
	} catch (err) {
		tryNotify(`/btw: append failed: ${(err as Error).message}`, "warning");
	}
}
