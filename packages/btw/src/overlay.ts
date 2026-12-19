/**
 * btw overlay (S5 / S6).
 *
 * Shows a dismissible overlay around a running side question. The body holds
 * the text of the latest assistant message, so a preamble written before a tool
 * call gives way to the answer; tool results are never shown, only one line of
 * tool activity while the question runs. An ending without an answer says so.
 * The run has its OWN AbortController — never ctx.signal — so Esc stops only the
 * side question and leaves the main turn untouched (AC6 / AC8). All keyboard
 * input is consumed by the overlay and never propagated to the main editor/turn.
 */

import type { Message } from "@earendil-works/pi-ai";
import { DynamicBorder, type ExtensionCommandContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";
import { type BtwEnding, type BtwRunEvents, type BtwRunResult, MAX_MODEL_CALLS } from "./side-session.js";

/** Starts the side question. Called once, when the host runs the overlay factory. */
export type BtwRunner = (signal: AbortSignal, events: BtwRunEvents) => Promise<BtwRunResult>;

export interface BtwOverlayResult {
	/** "dismiss" = close (Enter/Esc); "fork" = continue as a real turn in a new session (f); "append" = add to the current session (a). */
	action: "dismiss" | "fork" | "append";
	/** Assistant and tool result messages of a run that produced an answer. Set for "fork". */
	messages?: Message[];
	/** The text of the answer, for a run that produced one. Set for "append". */
	answer?: string;
}

/** What an ending without a plain answer tells the reader. */
function endingLine(result: BtwRunResult): string {
	const reasons: Record<BtwEnding, string> = {
		answered: "",
		truncated: "(truncated: the model hit its output limit)",
		"no-answer": "(no answer: the model returned no text)",
		limit: `(stopped: reached the limit of ${MAX_MODEL_CALLS} model calls)`,
		timeout: "(stopped: reached the time limit)",
		aborted: "(aborted)",
		error: `error: ${result.errorMessage ?? "unknown error"}`,
	};
	return reasons[result.ending];
}

/** One line of tool activity: the tool and what it works on. */
function toolLine(name: string, args: unknown): string {
	const a = (args ?? {}) as { path?: unknown; pattern?: unknown };
	const target = typeof a.path === "string" ? a.path : typeof a.pattern === "string" ? a.pattern : "";
	return target ? `${name} ${target}` : name;
}

/**
 * Render the overlay and run the single side call. Resolves with the user's
 * dismiss/fork choice (and the answer message if generation finished).
 *
 * Returns `undefined` when the host cannot show a custom overlay — notably RPC
 * mode, where `ctx.ui.custom()` is a no-op that returns `undefined` without ever
 * invoking the factory (rpc.md:966), even though `ctx.hasUI` is `true`
 * (rpc.md:975). The caller treats `undefined` as "overlay unavailable" and bails
 * gracefully (§10 notify-退避).
 */
export async function runBtwOverlay(
	ctx: ExtensionCommandContext,
	run: BtwRunner,
): Promise<BtwOverlayResult | undefined> {
	// Side-call abort controller — isolated from the main turn's ctx.signal.
	// Hoisted so we can also abort after a host-side dismiss (see below).
	const abort = new AbortController();
	// Whether the host actually invoked the factory. RPC's custom() is a no-op
	// that returns undefined WITHOUT running the factory; a GUI host (pi-studio)
	// runs it and returns undefined when the user dismisses via the host's Close
	// button / backdrop (bypassing our handleInput). We use this to tell the two
	// apart so a normal dismiss is not misreported as "overlay unavailable".
	let factoryRan = false;

	const result = await ctx.ui.custom<BtwOverlayResult | undefined>(
		(tui, theme, _kb, done) => {
			factoryRan = true;
			let acc = "";
			let activity = "";
			let statusLine = "…thinking…";
			let outcome: BtwRunResult | undefined;
			const failed = (): boolean => outcome?.ending === "error";

			// Handed to the caller only for a run that produced an answer, so a failed
			// or stopped run is never forked into a new session.
			const forkable = (): Message[] | undefined =>
				outcome?.ending === "answered" || outcome?.ending === "truncated" ? outcome.messages : undefined;

			// Likewise for append: only the text of a run that produced an answer.
			const appendable = (): string | undefined =>
				(outcome?.ending === "answered" || outcome?.ending === "truncated") && outcome.answer
					? outcome.answer
					: undefined;

			const container = new Container();
			const mdTheme = getMarkdownTheme();
			const topBorder = new DynamicBorder((s: string) => theme.fg("accent", s));
			const title = new Text(theme.fg("accent", theme.bold("Side question  ·  /btw")), 1, 0);
			const body = new Markdown("", 1, 1, mdTheme);
			const status = new Text("", 1, 0);
			const hint = new Text(
				theme.fg("dim", "Enter/Esc dismiss · c copy · a append to this session · f fork into a new session"),
				1,
				0,
			);
			const bottomBorder = new DynamicBorder((s: string) => theme.fg("accent", s));
			container.addChild(topBorder);
			container.addChild(title);
			container.addChild(body);
			container.addChild(status);
			container.addChild(hint);
			container.addChild(bottomBorder);

			const refresh = (): void => {
				body.setText(acc || theme.fg("dim", "…"));
				status.setText(statusLine ? theme.fg(failed() ? "error" : "dim", statusLine) : "");
				container.invalidate();
				tui.requestRender();
			};

			const events: BtwRunEvents = {
				onAssistantStart: () => {
					acc = "";
					activity = "";
					refresh();
				},
				onTextDelta: (delta) => {
					acc += delta;
					refresh();
				},
				onToolStart: (name, args) => {
					activity = toolLine(name, args);
					statusLine = activity;
					refresh();
				},
			};

			const finish = (result: BtwRunResult): void => {
				outcome = result;
				activity = "";
				acc = result.answer;
				statusLine = endingLine(result);
				refresh();
			};

			void run(abort.signal, events).then(finish, (err: unknown) => {
				finish({
					ending: "error",
					answer: "",
					messages: [],
					usage: [],
					errorMessage: err instanceof Error ? err.message : String(err),
				});
			});

			const component: Component & {
				actions?: { label: string; key: string }[];
				readonly markdown?: string;
			} = {
				// Host-neutral progressive enhancement: GUI hosts (e.g. pi-studio's
				// WebView) may render these as clickable buttons that dispatch the
				// corresponding key into handleInput. Ignored by the terminal TUI,
				// which uses the hint line + raw keys instead.
				actions: [
					{ label: "Copy", key: "c" },
					{ label: "Append", key: "a" },
					{ label: "Fork", key: "f" },
				],
				// Raw answer markdown for GUI hosts that render it natively (chat-like)
				// instead of the ANSI box (`render()`). Read each frame so streaming
				// updates flow through. Ignored by the terminal TUI. Shows only the
				// message — no border/title/hint — plus the tool activity or the reason
				// an ending has no plain answer, so neither is lost on such a host.
				get markdown(): string {
					const note = outcome ? statusLine : activity && `\`${activity}\``;
					if (acc) return note ? `${acc}\n\n${note}` : acc;
					return note || "…";
				},
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					// c → copy the answer to the clipboard via OSC 52 (a zero-width terminal
					// control sequence). Routed through tui.terminal so it does not disturb
					// the render diff, and copies to the user's local terminal even over SSH.
					// The overlay stays open; show a transient confirmation.
					if (data === "c") {
						const text = outcome ? acc : "";
						if (text) {
							const b64 = Buffer.from(text, "utf8").toString("base64");
							tui.terminal.write(`\x1b]52;c;${b64}\x07`);
							status.setText(theme.fg("success", "copied to clipboard"));
						} else {
							status.setText(theme.fg("dim", "(nothing to copy yet)"));
						}
						container.invalidate();
						tui.requestRender();
						return;
					}
					// a → append the question and the answer to the current session. With
					// no finished answer the overlay stays open and nothing is written.
					if (data === "a") {
						const answer = appendable();
						if (answer === undefined) {
							status.setText(theme.fg("dim", "(no finished answer to append yet)"));
							container.invalidate();
							tui.requestRender();
							return;
						}
						abort.abort();
						done({ action: "append", answer });
						return;
					}
					// f → fork (raw byte compare; matchesKey letter coverage is not relied
					// on — spec U-fork). Abort the side call first so it stops cleanly.
					if (data === "f") {
						abort.abort();
						done({ action: "fork", messages: forkable() });
						return;
					}
					if (matchesKey(data, "enter") || matchesKey(data, "escape")) {
						abort.abort();
						done({ action: "dismiss" });
						return;
					}
					// Swallow every other key: the overlay must not leak input to the
					// main editor/turn while it is open.
				},
			};
			return component;
		},
		{ overlay: true },
	);

	// The side call is done one way or another; make sure it is not left running
	// after a host-side dismiss (Close/backdrop) that bypassed our handleInput.
	abort.abort();

	// A GUI host resolves custom() with `undefined` on a Close/backdrop dismiss.
	// That is a normal dismiss (the factory ran), not "overlay unavailable" — only
	// treat undefined as unavailable when the factory never ran (RPC no-op).
	if (result === undefined) {
		return factoryRan ? { action: "dismiss" } : undefined;
	}
	return result;
}
