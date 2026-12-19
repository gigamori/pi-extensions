/**
 * lineage-sid: parent session id for a child-ledger session (D-13), reading
 * the `session-lineage` custom entry child-session-core writes
 * (createChildSessionManager, lineage.ts:91-101 — `appendCustomEntry(
 * "session-lineage", { parentSessionId, ... })`). handlers.ts uses it for
 * the child-ledger `tool_result` row's session_id substitution.
 */

import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { LineageEntryData } from "@gigamori/pi-child-session-core";

const LINEAGE_CUSTOM_TYPE = "session-lineage";

function isLineageEntry(entry: SessionEntry): entry is CustomEntry<LineageEntryData> {
	return entry.type === "custom" && entry.customType === LINEAGE_CUSTOM_TYPE;
}

/**
 * The first `session-lineage` entry's `parentSessionId`, or `undefined` when
 * no such entry exists (an in-memory child, per lineage.ts, or a non-child
 * session) — §9's control case.
 */
export function getParentSessionId(entries: readonly SessionEntry[]): string | undefined {
	for (const entry of entries) {
		if (isLineageEntry(entry)) {
			return entry.data?.parentSessionId;
		}
	}
	return undefined;
}
