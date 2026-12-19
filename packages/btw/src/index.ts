/**
 * Pi extension: btw — ephemeral single side question (/btw).
 *
 * Answers a side question in a disposable child session that inherits the
 * current conversation, can use read-only tools and keeps no message in the
 * session unless asked, shown in a dismissible overlay; its usage is recorded in
 * the session that asked. Runs even while the main turn is streaming. Optional
 * `f` forks the question and its run into a real turn.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBtwExtension } from "./btw.js";

// Re-exports for programmatic use / testing.
export { type CreateBtwOptions, createBtwExtension } from "./btw.js";
export { forkBtwTurn } from "./fork.js";
export { type BtwOverlayResult, type BtwRunner, runBtwOverlay } from "./overlay.js";
export { type BtwSlugs, buildSlugInjection, detectAndStripSlugs } from "./rolemode.js";
export {
	type BtwEnding,
	type BtwRunEvents,
	type BtwRunResult,
	MAX_MODEL_CALLS,
	READ_ONLY_TOOLS,
	runSideSession,
	type SideSessionDeps,
	type SideSessionParams,
	TIMEOUT_SECONDS,
} from "./side-session.js";

export default function (pi: ExtensionAPI): void {
	createBtwExtension()(pi);
}
