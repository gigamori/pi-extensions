import { describe, expect, it } from "vitest";
import { detectSlugs } from "./index.js";

describe("detectSlugs — colon format", () => {
	it("mode:plan at start", () => {
		expect(detectSlugs("mode:plan 質問テキスト")).toEqual({ mode: "plan" });
	});

	it("mode:survey with pj: prefix", () => {
		expect(detectSlugs("pj:foo mode:survey 質問")).toEqual({ mode: "survey" });
	});

	it("role:engineer", () => {
		expect(detectSlugs("role:engineer 質問")).toEqual({ role: "engineer" });
	});

	it('role:"senior engineer" (quoted)', () => {
		expect(detectSlugs('role:"senior engineer" 質問')).toEqual({ role: "senior engineer" });
	});

	it("mode + role together", () => {
		expect(detectSlugs("mode:plan role:engineer 質問")).toEqual({ mode: "plan", role: "engineer" });
	});

	it("mode:plan mid-text", () => {
		expect(detectSlugs("質問テキスト mode:plan が推奨")).toEqual({ mode: "plan" });
	});

	it("pj: + role: + mode: triple", () => {
		expect(detectSlugs("pj:foo role:engineer mode:plan 質問")).toEqual({ mode: "plan", role: "engineer" });
	});

	it("slash /role does NOT match", () => {
		expect(detectSlugs("mode:plan /role engineer 質問")).toEqual({ mode: "plan" });
	});
});

describe("detectSlugs — backtick spans are mentions, not invocations", () => {
	it("backticked mode does not invoke", () => {
		expect(detectSlugs("the turn stopped because of `mode:execute` rules")).toEqual({});
	});

	it("backticked role does not invoke", () => {
		expect(detectSlugs("it printed `role:engineer` verbatim")).toEqual({});
	});

	it("bare slug outside a span still invokes", () => {
		expect(detectSlugs("see `mode:execute` for contrast; mode:survey now")).toEqual({
			mode: "survey",
		});
	});

	it("mask is single-line: an unpaired backtick does not swallow the next line", () => {
		expect(detectSlugs("odd ` tick here\nmode:survey do the thing")).toEqual({ mode: "survey" });
	});
});
