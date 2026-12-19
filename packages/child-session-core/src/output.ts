/**
 * Child output extraction — the single copy of the getFinalOutput helper
 * previously replicated in subagent / skill-fork / taskflow router.
 */

import type { Message } from "@earendil-works/pi-ai";

/** Final assistant text from a collected child message list ("" when none). */
export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (typeof part !== "string" && part.type === "text") return part.text;
			}
		}
	}
	return "";
}
