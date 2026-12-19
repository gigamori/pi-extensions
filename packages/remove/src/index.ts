/**
 * Pi extension: remove — permanently delete the current session and the
 * child / grandchild sessions that subagent, skill-fork and the taskflow agent
 * tool created below it (/remove).
 *
 * Flow: refuse early when deletion cannot be confirmed or the session is busy →
 * build the plan → ask for confirmation → leave the old session → delete once
 * the old session has shut down. By default leaving is a switch to a new session
 * (`ctx.newSession({ withSession })`, and the deletion runs inside `withSession`);
 * a host can replace it through `RemoveOptions.leaveSession`. Either way
 * the deletion runs only after the old session's shutdown handlers have run:
 * deleting earlier would let them recreate the file.
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	executePlan,
	formatReport,
	type RemovalReport,
	reportFromUnexpectedError,
	reportHasProblems,
} from "./execute.js";
import { buildPlan, describeSession, formatConfirmMessage, type RemovalPlan } from "./plan.js";

export {
	type ExecuteDeps,
	executePlan,
	formatReport,
	type RemovalReport,
	reportFromUnexpectedError,
	reportHasProblems,
} from "./execute.js";
export {
	buildPlan,
	describeSession,
	formatConfirmMessage,
	MAX_LISTED,
	postOrder,
	type RemovalPlan,
} from "./plan.js";

export const COMMAND_NAME = "remove";

type NotifyType = "info" | "warning" | "error";

export type RemovalNotify = (message: string, type: "info" | "warning" | "error") => void;

/** Runs the deletion and reports the result through `notify`. Never rejects. */
export type AfterLeave = (notify: RemovalNotify) => Promise<void>;

/**
 * Leave the session `ctx` belongs to, then call `afterLeave` once the session has shut down
 * (session_shutdown handled, session disposed). Resolve `{ cancelled: true }` when the session
 * was not left; `afterLeave` must not be called then. Reject only when the session was not left.
 */
export type LeaveSession = (ctx: ExtensionCommandContext, afterLeave: AfterLeave) => Promise<{ cancelled: boolean }>;

export interface RemoveOptions {
	/** Replaces the default leave, `ctx.newSession({ withSession })`. */
	leaveSession?: LeaveSession;
}

const defaultLeaveSession: LeaveSession = (ctx, afterLeave) =>
	ctx.newSession({
		withSession: (newCtx) => afterLeave((message, type) => safeNotify(newCtx, message, type)),
	});

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Notify without ever throwing: the context may be stale after a switch, or the host may have no UI. */
function safeNotify(
	ctx: { ui: { notify(message: string, type?: NotifyType): void } },
	message: string,
	type: NotifyType,
) {
	try {
		ctx.ui.notify(message, type);
	} catch {
		/* nothing more can be done for the user; the caller's outcome does not depend on the notice */
	}
}

async function runRemove(
	ctx: ExtensionCommandContext,
	leave: LeaveSession,
	hostLeave: boolean,
	hasShutDown: () => boolean,
): Promise<void> {
	const refuse = (reason: string) => safeNotify(ctx, `remove: Nothing was deleted. ${reason}`, "warning");
	// For a leave that ended without afterLeave. The session may have shut down anyway (a switch that failed after
	// closing it, or a close by someone else), and then its ctx is invalid: the console line is the only record.
	const reportNotLeft = (text: string, type: NotifyType) => {
		if (hasShutDown()) {
			console.error(`[remove] ${text}`);
			return;
		}
		safeNotify(ctx, `remove: ${text}`, type);
	};

	if (!ctx.hasUI) return refuse("A confirmation dialog is required and this mode has none.");
	if (!ctx.isIdle() || ctx.hasPendingMessages()) {
		return refuse("The agent is busy or has queued messages; run it again when idle.");
	}
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) return refuse("This session has no file (in-memory or --no-session).");
	if (!existsSync(sessionFile)) return refuse("The session file has not been written yet.");

	let plan: RemovalPlan;
	try {
		plan = buildPlan(sessionFile);
	} catch (err) {
		return refuse(`The deletion plan could not be built (${messageOf(err)}).`);
	}

	const confirmed = await ctx.ui.confirm(
		"Delete this session permanently?",
		formatConfirmMessage(plan, describeSession(ctx.sessionManager)),
	);
	if (!confirmed) return;

	let replaced = false;
	let leftNotify: RemovalNotify | undefined;
	const afterLeave: AfterLeave = async (notify) => {
		replaced = true;
		leftNotify = notify;
		try {
			let report: RemovalReport;
			try {
				report = executePlan(plan);
			} catch (err) {
				report = reportFromUnexpectedError(plan, err);
			}
			notify(formatReport(report), reportHasProblems(report) ? "error" : "info");
		} catch (err) {
			console.error(`[remove] report failed: ${messageOf(err)}`);
		}
	};
	try {
		const result = await leave(ctx, afterLeave);
		if (result.cancelled) {
			reportNotLeft(
				hostLeave
					? "Nothing was deleted. The host did not close the session."
					: "Nothing was deleted. The session switch was cancelled.",
				"warning",
			);
		} else if (!replaced) {
			reportNotLeft(
				hostLeave
					? "Nothing was deleted. The host left the session without running the deletion step, " +
							"so the original session was left in place."
					: "Nothing was deleted. The host switched sessions without running the post-switch " +
							"callback (withSession), so the original session was left in place.",
				"warning",
			);
		}
	} catch (err) {
		const failed = hostLeave ? "The host failed to close the session" : "The session switch failed";
		const reportedLate = hostLeave
			? "The host reported an error after the deletion step ran"
			: "The session switch reported an error after the deletion step ran";
		if (replaced) {
			// The old session has been closed, so its ctx is invalid: report through the notify afterLeave was handed.
			console.error(`[remove] ${reportedLate}: ${messageOf(err)}`);
			try {
				leftNotify?.(`remove: ${reportedLate}: ${messageOf(err)}`, "error");
			} catch {
				/* the console line above is the remaining record */
			}
			return;
		}
		reportNotLeft(`Nothing was deleted. ${failed}: ${messageOf(err)}.`, "error");
	}
}

export function createRemoveExtension(options?: RemoveOptions): ExtensionFactory {
	const hostLeave = options?.leaveSession;
	const leave = hostLeave ?? defaultLeaveSession;
	return (pi: ExtensionAPI) => {
		// This instance belongs to one session; session_shutdown is emitted before that session's ctx becomes invalid.
		let shutDown = false;
		pi.on("session_shutdown", () => {
			shutDown = true;
		});
		pi.registerCommand(COMMAND_NAME, {
			description: "Permanently delete this session and its subagent / skill-fork child sessions",
			handler: async (_args, ctx) => {
				try {
					await runRemove(ctx, leave, hostLeave !== undefined, () => shutDown);
				} catch (err) {
					safeNotify(ctx, `remove: Unexpected error: ${messageOf(err)}`, "error");
				}
			},
		});
	};
}

export default function (pi: ExtensionAPI): void {
	createRemoveExtension()(pi);
}
