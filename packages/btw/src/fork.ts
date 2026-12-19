/**
 * btw fork continuation + auto-switch (S9).
 *
 * `forkBtwTurn` turns the ephemeral question and the messages of its run (tool
 * exchanges included, so the fork keeps what the answer rests on) into a real
 * turn in a NEW session that inherits the parent conversation, leaving the parent session
 * unchanged (AC7). `performForkSwitch` then switches the live UI to that fork so
 * the user lands in it (no `pi --resume` needed).
 *
 * Fork creation deliberately does NOT use `ctx.fork()`: verified on-device, it
 * tears down and reloads the runtime (disposing the running extension) and
 * therefore deadlocks when invoked from within the extension's own code —
 * `ctx.fork(leaf)` never resolves. It also requires a *user*-message entry,
 * whereas the leaf after a completed turn is an assistant message. Instead we
 * branch at the SessionManager layer (file write only): `createBranchedSession`
 * copies root→leaf into a fresh file via a SEPARATE manager opened on the parent,
 * so the live session — and the parent file on disk — stay untouched, then append
 * the side question and its run to the fork file.
 *
 * Switching, by contrast, uses `ctx.switchSession(forkPath)` and — unlike
 * `ctx.fork` — does NOT deadlock from inside the command handler (verified
 * on-device: it resolves and replaces the session). The only constraint is that
 * `ctx` becomes stale the moment the switch completes: after a successful switch
 * we must not touch `ctx` at all (no notify). The invariant we hold is that the
 * fork file always exists on disk; the auto-switch and every notify are
 * best-effort on top of that durable fallback.
 */

import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";

export async function forkBtwTurn(
	ctx: ExtensionCommandContext,
	question: string,
	messages: readonly Message[],
	timestamp: number,
): Promise<string | undefined> {
	// Snapshot a consistent parent: wait until the main turn is no longer streaming.
	await ctx.waitForIdle();

	const parentFile = ctx.sessionManager.getSessionFile();
	const sessionDir = ctx.sessionManager.getSessionDir();
	const leaf = ctx.sessionManager.getLeafId();
	if (!parentFile || !leaf) {
		ctx.ui.notify("/btw: fork needs a persisted session (not available with --no-session)", "warning");
		return undefined;
	}

	// Branch root→leaf into a new file via a SEPARATE manager. createBranchedSession
	// repoints the manager it is called on to the new file, so we use a throwaway
	// one and leave ctx.sessionManager (the live session) on the parent.
	const worker = SessionManager.open(parentFile, sessionDir);
	const forkPath = worker.createBranchedSession(leaf);
	if (!forkPath) {
		ctx.ui.notify("/btw: could not create a fork session", "warning");
		return undefined;
	}

	// worker now points at the fork; append the side question and its run as a real turn.
	const userMessage: UserMessage = {
		role: "user",
		content: [{ type: "text", text: question }],
		timestamp,
	};
	worker.appendMessage(userMessage);
	for (const message of messages) worker.appendMessage(message);

	return forkPath;
}

/**
 * Switch the live UI to a fork file created by {@link forkBtwTurn}, inline from
 * the command handler (verified: `ctx.switchSession` does not deadlock here).
 *
 * Contracts:
 * - Guard: only switch when the session is idle and has no queued turns, so we
 *   never tear down an in-flight/pending main turn (fail-safe = do not switch).
 * - Success (`cancelled === false`): the session is replaced and `ctx` is now
 *   stale — do NOT touch `ctx`. The visible session change is the confirmation.
 * - Every notify is best-effort: `ctx.ui` (and the guard reads) throw once `ctx`
 *   is stale, so each is wrapped; the fork file on disk is the durable fallback.
 * - Never throws: the caller awaits this inline, so all paths are contained here.
 */
export async function performForkSwitch(ctx: ExtensionCommandContext, forkPath: string): Promise<void> {
	const resumeHint = `fork saved to ${forkPath} (resume: pi --resume)`;
	// Best-effort: notify throws if ctx went stale mid-switch; the fork file remains.
	const tryNotify = (msg: string, level: "info" | "warning"): void => {
		try {
			ctx.ui.notify(msg, level);
		} catch {
			// ctx stale — nothing more we can surface; fork file is the fallback.
		}
	};

	// Reading isIdle/hasPendingMessages can itself throw if a concurrent
	// replacement already staled ctx — treat that as "do not switch".
	let canSwitch: boolean;
	try {
		canSwitch = ctx.isIdle() && !ctx.hasPendingMessages();
	} catch {
		tryNotify(`/btw: session changed, not switching — ${resumeHint}`, "warning");
		return;
	}
	if (!canSwitch) {
		tryNotify(`/btw: session busy, not switching — ${resumeHint}`, "warning");
		return;
	}

	try {
		const result = await ctx.switchSession(forkPath);
		if (result.cancelled) {
			// Switch was cancelled (e.g. a session_before_switch handler); ctx is
			// still valid because no replacement happened.
			tryNotify(`/btw: switch cancelled — ${resumeHint}`, "warning");
		}
		// Success: ctx is stale now. Do not touch it.
	} catch (err) {
		tryNotify(`/btw: switch failed: ${(err as Error).message} — ${resumeHint}`, "warning");
	}
}
