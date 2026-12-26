/**
 * /btw command — a side question answered by a one-message fork (Claude Code
 * `/btw` analogue, with read-only tools).
 *
 * Flow:
 *   guard hasUI → detect+strip slugs → guard empty question → guard model
 *   → build the mode/role injection → run the overlay around a disposable child
 *   session → optional append (a) or fork (f) continuation → record the usage.
 *
 * Contracts: the question and the answer reach the parent session only when the
 * user presses `a` (Append, which writes them into it; AC2); what the side
 * question consumed is recorded in the session that asked however it ends
 * (dismiss, `a`, `f`; `pi.appendUsage`, kind "btw", one entry per
 * provider/model). The child can only use read-only tools (AC3), one user
 * message goes in (AC4), and the child has its own session id and signal (AC8).
 * registerCommand dispatches /btw ahead of the streaming gate, so it runs even
 * while the main turn is in flight (AC5).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type ChildExtensionsConfig,
	ChildServicesCache,
	retireChildServicesOnShutdown,
} from "@gigamori/pi-child-session-core";
import { appendBtwTurn } from "./append.js";
import { forkBtwTurn, performForkSwitch } from "./fork.js";
import { runBtwOverlay } from "./overlay.js";
import { buildSlugInjection, detectAndStripSlugs } from "./rolemode.js";
import { type BtwRunResult, runSideSession } from "./side-session.js";

/** Options for {@link createBtwExtension}. */
export interface CreateBtwOptions {
	/**
	 * Path to role-mode's `default-modes.yaml`, forwarded to role-mode's loader so
	 * `/btw mode:<name>` / `role:<value>` injection works in bundling hosts (e.g.
	 * pi-studio) where role-mode's own `import.meta.url` cannot locate the asset.
	 * Omit when role-mode auto-discovers it (the `pi --extension` path).
	 */
	defaultsPath?: string;
	/**
	 * The host's child extensions, read at each side question. Only its mandatory
	 * entries (guards) reach the child. Omitted = no extension in the child; the
	 * model's provider is synced from the host either way.
	 */
	childExtensions?: (cwd: string, env: { projectTrusted: boolean }) => Promise<ChildExtensionsConfig>;
}

export function createBtwExtension(opts?: CreateBtwOptions): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		// Retires each bundle that leaves it and, on session_shutdown, waits for their credential writes.
		const servicesCache = new ChildServicesCache();
		retireChildServicesOnShutdown(pi, servicesCache);
		pi.on("session_start", () => {
			servicesCache.clear();
		});

		pi.registerCommand("btw", {
			description:
				"Ask an ephemeral side question with the current context (read-only tools; the question and answer are not recorded)",
			handler: async (args, ctx) => {
				// Headless / no-overlay surfaces cannot show the overlay (spec §10 constraint).
				if (!ctx.hasUI) {
					ctx.ui.notify("/btw requires interactive mode (overlay unavailable)", "error");
					return;
				}

				// §7 B: explicit slug detection + strip. Default (no slug) = pure Q&A.
				const { slugs, question } = detectAndStripSlugs(args ?? "");
				if (!question) {
					ctx.ui.notify("/btw: enter a question, e.g. /btw why does X fail?", "warning");
					return;
				}

				const model = ctx.model;
				if (!model) {
					ctx.ui.notify("/btw: no model selected", "error");
					return;
				}

				// §7 C: the injection is appended to the child's system prompt.
				const { injection, loadError } = buildSlugInjection(
					slugs,
					ctx.cwd,
					ctx.isProjectTrusted(),
					opts?.defaultsPath,
				);
				if (loadError) {
					// (theme5 (d)) The user asked for a mode/role but defaults could not be
					// loaded; degrade to plain Q&A but say so instead of silently dropping it.
					ctx.ui.notify("btw: mode/role defaults unavailable — answering without mode rules", "warning");
					console.warn(`[btw] mode/role defaults load failed: ${loadError}`);
				}
				// The run outlives the overlay when it is dismissed before the answer, so keep it to record its usage.
				const side: { run?: Promise<BtwRunResult> } = {};
				const result = await runBtwOverlay(ctx, (signal, events) => {
					side.run = runSideSession(
						ctx,
						{ question, ...(injection ? { injection } : {}) },
						{ servicesCache, ...(opts?.childExtensions ? { childExtensions: opts.childExtensions } : {}) },
						signal,
						events,
					);
					return side.run;
				});

				// A side question's consumption counts in this session's totals. A `pi` left behind by a session
				// replacement throws (stale); that record is then lost with a warning.
				const recordUsage = (outcome: BtwRunResult): void => {
					for (const { provider, model, usage } of outcome.usage) {
						try {
							pi.appendUsage({ kind: "btw", provider, model, usage });
						} catch (err) {
							console.warn(
								`[btw] child usage not recorded for ${provider}/${model}: ${err instanceof Error ? err.message : String(err)}`,
							);
						}
					}
				};
				// Without holding the handler: the run may still be stopping after a dismiss. A rejected run has
				// already been reported by the overlay.
				const recordWhenDone = (): void => {
					void side.run?.then(recordUsage, () => undefined);
				};

				// Overlay-incapable surface (e.g. RPC, where custom() is a no-op
				// returning undefined yet hasUI is true) — bail without recording (§10).
				if (!result) {
					ctx.ui.notify("/btw: side-question overlay is unavailable in this mode", "warning");
					return;
				}

				// Append: only on explicit `a`, only with a finished answer. appendBtwTurn
				// does its own guards and notifies; it never throws.
				if (result.action === "append") {
					if (!result.answer) {
						ctx.ui.notify("/btw: no finished answer to append", "warning");
						recordWhenDone();
						return;
					}
					// `a` needs a finished answer, so the run has ended. Record before the append: `pi` is stale once
					// the switch succeeds, and the append hangs its messages off the live leaf it reads after the main
					// turn, which keeps the usage entry among their ancestors.
					if (side.run) recordUsage(await side.run);
					await appendBtwTurn(ctx, question, result.answer, Date.now());
					return;
				}

				// S9: fork continuation only on explicit `f`, only with a finished answer.
				if (result.action === "fork") {
					if (!result.messages?.length) {
						ctx.ui.notify("/btw: no finished answer to fork", "warning");
						recordWhenDone();
						return;
					}
					// forkBtwTurn writes the fork file at the SessionManager layer (no
					// teardown/reload), returning its path. performForkSwitch then switches
					// the live UI to it inline — ctx.switchSession does not deadlock here
					// (unlike ctx.fork). performForkSwitch never throws; forkBtwTurn can, on an I/O error.
					// The run has ended (`f` needs a finished answer). Record in this session after the fork file is
					// written, so the fork does not copy the usage entry (its own messages carry the usage), and before
					// the switch, after which `pi` is stale. Also when no fork file could be made, and if forkBtwTurn
					// throws after all (an I/O error), since the side question was paid for either way.
					let forkPath: string | undefined;
					try {
						forkPath = await forkBtwTurn(ctx, question, result.messages, Date.now());
					} finally {
						if (side.run) recordUsage(await side.run);
					}
					if (forkPath) {
						await performForkSwitch(ctx, forkPath);
					}
					return;
				}
				// Dismiss (Enter/Esc, or the host's Close): neither the question nor the answer reaches the parent
				// session; only the usage is recorded, once the run ends.
				recordWhenDone();
			},
		});
	};
}
