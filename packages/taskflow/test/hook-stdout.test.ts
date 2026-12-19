import { describe, expect, it } from "vitest";
import type { HookOutput } from "../src/hook-runner.js";
import { classifyHookOutput } from "../src/hook-stdout.js";

describe("classifyHookOutput", () => {
	it("passes through none", () => {
		const output: HookOutput = { kind: "none" };
		expect(classifyHookOutput(output)).toEqual({ kind: "none" });
	});

	it("passes through text", () => {
		const output: HookOutput = { kind: "text", text: "hello" };
		expect(classifyHookOutput(output)).toEqual({ kind: "text", text: "hello" });
	});

	it("reads additionalContext as context", () => {
		const output: HookOutput = {
			kind: "json",
			value: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "notes" } },
		};
		expect(classifyHookOutput(output)).toEqual({ kind: "context", text: "notes" });
	});

	it("reads a deny permission decision", () => {
		const output: HookOutput = {
			kind: "json",
			value: {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: "blocked",
				},
			},
		};
		expect(classifyHookOutput(output)).toEqual({ kind: "deny", reason: "blocked" });
	});

	it("defaults a missing deny reason to an empty string", () => {
		const output: HookOutput = { kind: "json", value: { hookSpecificOutput: { permissionDecision: "deny" } } };
		expect(classifyHookOutput(output)).toEqual({ kind: "deny", reason: "" });
	});

	it("reads a top level block decision", () => {
		const output: HookOutput = { kind: "json", value: { decision: "block", reason: "stop here" } };
		expect(classifyHookOutput(output)).toEqual({ kind: "block", reason: "stop here" });
	});

	it("defaults a missing block reason to an empty string", () => {
		const output: HookOutput = { kind: "json", value: { decision: "block" } };
		expect(classifyHookOutput(output)).toEqual({ kind: "block", reason: "" });
	});

	it("treats an empty object as none", () => {
		const output: HookOutput = { kind: "json", value: {} };
		expect(classifyHookOutput(output)).toEqual({ kind: "none" });
	});

	it("treats an unrecognized json shape as none", () => {
		const output: HookOutput = { kind: "json", value: { somethingElse: true } };
		expect(classifyHookOutput(output)).toEqual({ kind: "none" });
	});

	it("treats a json array as none", () => {
		const output: HookOutput = { kind: "json", value: [1, 2, 3] };
		expect(classifyHookOutput(output)).toEqual({ kind: "none" });
	});
});
