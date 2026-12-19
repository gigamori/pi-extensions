import { describe, expect, it } from "vitest";
import {
	carriedHistoryLines,
	classifyResolveRc2,
	composeLookupLine,
	consumeStaleMarker,
	isBashAbsent,
} from "./activation-logic.js";

describe("classifyResolveRc2", () => {
	it("treats the exact NO-WIKI sentinel as dormant", () => {
		expect(classifyResolveRc2("NO-WIKI")).toBe("dormant");
		expect(classifyResolveRc2("  NO-WIKI\n")).toBe("dormant");
	});

	it("treats NO-WIKI preceded by a pj-skip diagnostic line as dormant", () => {
		const pjSkip = "pj-skip: sid given but /path/to/_projects/_state/sid.json is absent/unreadable/has no project";
		expect(classifyResolveRc2(`${pjSkip}\nNO-WIKI`)).toBe("dormant");
		expect(classifyResolveRc2(`${pjSkip}\nNO-WIKI\n`)).toBe("dormant");
		expect(classifyResolveRc2(`${pjSkip}\r\nNO-WIKI\r\n`)).toBe("dormant");
	});

	it("treats any other exit-2 stderr as a surfaceable error", () => {
		expect(classifyResolveRc2("usage: llmwiki resolve-root")).toBe("error");
		expect(classifyResolveRc2("NOT-A-WIKI")).toBe("error");
		expect(classifyResolveRc2("unknown verb: resolve-root")).toBe("error");
		expect(classifyResolveRc2("")).toBe("error");
	});
});

describe("consumeStaleMarker", () => {
	it("reports a drop when a marker was present and clears it", () => {
		expect(consumeStaleMarker({ slug: null })).toEqual({ next: null, dropped: true });
		expect(consumeStaleMarker({ slug: "notes" })).toEqual({ next: null, dropped: true });
	});

	it("reports no drop when there was no marker", () => {
		expect(consumeStaleMarker(null)).toEqual({ next: null, dropped: false });
	});
});

describe("isBashAbsent", () => {
	it("treats bash as absent when it is selected but hidden behind a wrapper tool", () => {
		expect(isBashAbsent({ selectedTools: ["read", "bash"], hiddenTools: ["bash"] })).toBe(true);
	});

	it("treats a selected bash as present when nothing hides it", () => {
		expect(isBashAbsent({ selectedTools: ["read", "bash"], hiddenTools: [] })).toBe(false);
		expect(isBashAbsent({ selectedTools: ["read", "bash"] })).toBe(false);
		expect(isBashAbsent({ selectedTools: ["read", "bash"], hiddenTools: ["write"] })).toBe(false);
		expect(isBashAbsent(undefined)).toBe(false);
	});

	it("treats a selection without bash as absent", () => {
		expect(isBashAbsent({ selectedTools: ["read", "grep"], hiddenTools: [] })).toBe(true);
		expect(isBashAbsent({ selectedTools: [] })).toBe(true);
	});
});

describe("composeLookupLine", () => {
	const line = composeLookupLine("C:/pkg/bin", "C:/wikis/main");

	it("carries the exact one-line search command for the resolved root", () => {
		expect(line).toContain('uv run --script "C:/pkg/bin/llmwiki" search "C:/wikis/main" --q "<distinctive words>"');
		expect(line).not.toMatch(/\$\{|\$\(/);
		expect(line).not.toContain("\n");
	});

	it("says how to read the blocks and what to pass to a delegated subagent", () => {
		expect(line).toContain("`<tier> <rel_path>`");
		expect(line).toContain("relative to the wiki root");
		expect(line).toContain("pass the search command to the subagent");
	});

	it("tells the model not to search the wiki any other way", () => {
		expect(line).toContain("Do not search the wiki with grep, rg, findstr or any other way");
	});
});

describe("carriedHistoryLines", () => {
	it("returns only the CARRIED history lines, in order, without the other stderr text", () => {
		const stderr = [
			"[wiki] write_mode = explicit (wiki)",
			"CARRIED history wiki/derived/a.md 1 of 3",
			"warning: something else",
			"CARRIED history wiki/derived/b.md 2 of 2",
		].join("\n");
		expect(carriedHistoryLines(stderr)).toEqual([
			"CARRIED history wiki/derived/a.md 1 of 3",
			"CARRIED history wiki/derived/b.md 2 of 2",
		]);
	});

	it("accepts CRLF line ends and returns nothing for an empty stderr", () => {
		expect(carriedHistoryLines("CARRIED history wiki/derived/a.md 1 of 1\r\n")).toEqual([
			"CARRIED history wiki/derived/a.md 1 of 1",
		]);
		expect(carriedHistoryLines("")).toEqual([]);
	});

	it("does not take a line that merely mentions the phrase", () => {
		expect(carriedHistoryLines("note: CARRIED history is reported on success")).toEqual([]);
	});
});
