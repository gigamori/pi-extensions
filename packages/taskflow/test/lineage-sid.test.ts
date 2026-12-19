import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { LineageEntryData } from "@gigamori/pi-child-session-core";
import { describe, expect, it } from "vitest";
import { getParentSessionId } from "../src/lineage-sid.js";

function lineageEntry(id: string, data: LineageEntryData): CustomEntry<LineageEntryData> {
	return { type: "custom", id, parentId: null, timestamp: "2026-09-18T00:00:00Z", customType: "session-lineage", data };
}

function otherEntry(id: string): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-09-18T00:00:00Z",
		customType: "some-other-extension",
		data: {},
	} as SessionEntry;
}

describe("getParentSessionId", () => {
	it("returns the parentSessionId from a single session-lineage entry", () => {
		const entries: SessionEntry[] = [
			otherEntry("e1"),
			lineageEntry("e2", { kind: "subagent", parentSessionId: "parent-1", parentSessionPath: "/p/s.jsonl", goal: "g" }),
		];
		expect(getParentSessionId(entries)).toBe("parent-1");
	});

	it("returns undefined when there is no session-lineage entry", () => {
		const entries: SessionEntry[] = [otherEntry("e1"), otherEntry("e2")];
		expect(getParentSessionId(entries)).toBeUndefined();
	});

	it("returns undefined for an empty entry list", () => {
		expect(getParentSessionId([])).toBeUndefined();
	});

	it("returns the first entry's parentSessionId when multiple session-lineage entries exist", () => {
		const entries: SessionEntry[] = [
			lineageEntry("e1", { kind: "subagent", parentSessionId: "first", parentSessionPath: "/p/a.jsonl", goal: "g1" }),
			lineageEntry("e2", { kind: "skill-fork", parentSessionId: "second", parentSessionPath: "/p/b.jsonl", goal: "g2" }),
		];
		expect(getParentSessionId(entries)).toBe("first");
	});

	it("returns undefined when the matching entry has no parentSessionId (in-memory parent)", () => {
		const entries: SessionEntry[] = [
			lineageEntry("e1", { kind: "subagent", parentSessionPath: "/p/a.jsonl", goal: "g1" }),
		];
		expect(getParentSessionId(entries)).toBeUndefined();
	});
});
