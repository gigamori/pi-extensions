/**
 * agent-marker: the custom entry agent-tool.ts appends to each Agent tool child
 * session before its first prompt, and the check a child-ledger instance makes
 * before it runs child_context.py. The host gives an Agent tool child the same
 * child-ledger instance as a subagent child, so the instance alone cannot tell
 * them apart. An Agent tool child gets no project context: its input is the
 * JSON block the instruction that launches it specifies.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const AGENT_MARKER_CUSTOM_TYPE = "taskflow-agent";

export interface AgentMarkerData {
	/** The agent's name, without the `taskflow:` prefix. */
	name: string;
}

/** True when the session holds the marker, that is, the Agent tool started it. */
export function isAgentToolChild(entries: readonly SessionEntry[]): boolean {
	return entries.some((entry) => entry.type === "custom" && entry.customType === AGENT_MARKER_CUSTOM_TYPE);
}
