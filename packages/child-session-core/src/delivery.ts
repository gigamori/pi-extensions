/**
 * Stale-safe child result delivery (design D1-D3).
 *
 * Channel facts (PoC(ii), 2026-07-14): after ExtensionRunner.invalidate()
 * the captured `pi` throws permanently; per-event ctx of LATER events stays
 * healthy; but on a MID-FLIGHT invalidate (handler already running when the
 * host session is replaced/disposed) both the captured `pi` AND the event
 * ctx — including ctx.ui — throw. The only channels alive in every phase are
 * the handler's return value and the console. Therefore every delivery chain
 * here terminates in a return-channel or console fallback (D3), and every
 * degradation is logged (fail-visible, D1).
 */

const DEGRADE_PREFIX = "[child-session] result delivery degraded";

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function degrade(from: string, to: string, err: unknown): void {
	console.error(`${DEGRADE_PREFIX}: ${from} failed (${errText(err)}) → ${to}`);
}

/** Options forwarded to pi.sendMessage (deliverAs per design E3, set by the caller). */
export interface SendMessageOptions {
	triggerTurn?: boolean;
	deliverAs?: "steer" | "followUp" | "nextTurn";
}

/** Minimal captured-pi surface used for delivery. */
export interface PiSendLike {
	sendMessage(
		message: { customType: string; content: unknown; display?: boolean; details?: unknown },
		options?: SendMessageOptions,
	): void;
}

/** Minimal command-ctx surface used for the notify fallback. */
export interface CommandCtxLike {
	ui?: { notify?: (message: string, level: "info" | "warning" | "error") => void };
}

export interface ChildResultPayload {
	/** Skill or agent name, used in fallback tags and degrade logs. */
	name: string;
	/** customType of the delivered custom message (e.g. "skill-fork-result"). */
	customType: string;
	/** Message content, passed to sendMessage as-is (string or content blocks). */
	content: unknown;
	/** Plain-text form of the result, used by text fallbacks. */
	outputText: string;
	/** Persisted details (should embed sessionLineage; L3). */
	details?: unknown;
	/** D2: child session file path — lets any degraded channel point at the full result. */
	childSessionPath?: string;
}

/**
 * Fallback delivery text for the input-transform channel. Must NOT start
 * with "/skill:" so the core inline <skill> expansion cannot re-run the
 * skill (generalized from skill-fork cb4ee7c).
 */
export function buildForkResultFallbackText(name: string, output: string, childSessionPath?: string): string {
	const pathLine = childSessionPath ? `\n(child session: ${childSessionPath})` : "";
	return `<skill-fork-result name="${name}">\n${output}\n</skill-fork-result>${pathLine}\n\nThe skill fork already executed. Relay the result above to the user verbatim; do not re-run the skill.`;
}

/** Result the input handler should return verbatim. */
export type InputDeliveryResult = { action: "handled" } | { action: "transform"; text: string };

/**
 * Input-handler channel chain (D1): pi.sendMessage → input transform.
 * The transform return rides the live emitting runner and survives even a
 * mid-flight invalidate; lineage is already durable child-side (L1), so a
 * text-only fallback loses nothing that cannot be recovered.
 */
export function deliverForkResult(
	pi: PiSendLike,
	payload: ChildResultPayload,
	options?: SendMessageOptions,
): InputDeliveryResult {
	try {
		pi.sendMessage(
			{ customType: payload.customType, content: payload.content, display: true, details: payload.details },
			options ?? { triggerTurn: true },
		);
		return { action: "handled" };
	} catch (err) {
		degrade(`sendMessage(${payload.customType})`, "input-transform", err);
		return {
			action: "transform",
			text: buildForkResultFallbackText(payload.name, payload.outputText, payload.childSessionPath),
		};
	}
}

const NOTIFY_HEAD_CHARS = 200;

/**
 * Command-handler channel chain (D1): pi.sendMessage → ctx.ui.notify(head +
 * child path) → console.error(full output + path). ctx.ui can itself be
 * stale on mid-flight replacement (PoC(ii) item 11), hence the console
 * terminal.
 */
export function deliverCommandResult(
	pi: PiSendLike,
	ctx: CommandCtxLike,
	payload: ChildResultPayload,
	options?: SendMessageOptions,
): void {
	try {
		pi.sendMessage(
			{ customType: payload.customType, content: payload.content, display: true, details: payload.details },
			options,
		);
		return;
	} catch (err) {
		degrade(`sendMessage(${payload.customType})`, "ctx.ui.notify", err);
	}
	const head =
		payload.outputText.length > NOTIFY_HEAD_CHARS
			? `${payload.outputText.slice(0, NOTIFY_HEAD_CHARS)}...`
			: payload.outputText;
	const pathNote = payload.childSessionPath ? ` (full result: ${payload.childSessionPath})` : "";
	try {
		if (!ctx.ui?.notify) throw new Error("ctx.ui.notify unavailable");
		ctx.ui.notify(`[${payload.name}] result delivery failed; output: ${head}${pathNote}`, "warning");
		return;
	} catch (err) {
		degrade("ctx.ui.notify", "console", err);
	}
	console.error(
		`[child-session] ${payload.name} completed but result delivery failed on all channels. Output follows${pathNote}:\n${payload.outputText}`,
	);
}
