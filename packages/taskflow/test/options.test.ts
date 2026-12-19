import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_AGENT_TOOL_TIMEOUT_MS,
	DEFAULT_HOOK_TIMEOUT_MS,
	MAX_AGENT_TOOL_TIMEOUT_MS,
	resolveAgentToolTimeoutMs,
	resolveOptions,
	resolveTimeoutMs,
	USER_PROMPT_SUBMIT_TIMEOUT_MS,
} from "../src/options.js";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

describe("resolveOptions", () => {
	it("defaults mode to full", () => {
		expect(resolveOptions().mode).toBe("full");
	});

	it("keeps an explicit mode", () => {
		expect(resolveOptions({ mode: "child-ledger" }).mode).toBe("child-ledger");
	});

	it("passes env, agentModel, onProjectResolved, and childExtensionFactories through unchanged", () => {
		const agentModel = () => undefined;
		const onProjectResolved = () => {};
		const env = { FOO: "bar" };
		const childExtensionFactories: never[] = [];
		const resolved = resolveOptions({ env, agentModel, onProjectResolved, childExtensionFactories });
		expect(resolved.env).toBe(env);
		expect(resolved.agentModel).toBe(agentModel);
		expect(resolved.onProjectResolved).toBe(onProjectResolved);
		expect(resolved.childExtensionFactories).toBe(childExtensionFactories);
	});

	it("passes the hookTimeoutMs and agentToolTimeoutMs getters through unchanged and leaves them unset by default", () => {
		const hookTimeoutMs = () => 1234;
		const agentToolTimeoutMs = () => 5678;
		const resolved = resolveOptions({ hookTimeoutMs, agentToolTimeoutMs });
		expect(resolved.hookTimeoutMs).toBe(hookTimeoutMs);
		expect(resolved.agentToolTimeoutMs).toBe(agentToolTimeoutMs);
		expect(resolveOptions().hookTimeoutMs).toBeUndefined();
		expect(resolveOptions().agentToolTimeoutMs).toBeUndefined();
	});

	it("passes prepareHookView through unchanged and leaves it unset by default", () => {
		const prepareHookView = () => ({ cwd: "/view", dispose: () => {} });
		expect(resolveOptions({ prepareHookView }).prepareHookView).toBe(prepareHookView);
		expect(resolveOptions().prepareHookView).toBeUndefined();
	});

	it("keeps an explicit log function instead of the default", () => {
		const log = vi.fn();
		expect(resolveOptions({ log }).log).toBe(log);
	});

	it("defaults log to a function that calls console.warn for warn and console.error for error", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = resolveOptions().log;
		log("warn", "a warning");
		log("error", "an error");
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy).toHaveBeenCalledTimes(1);
		warnSpy.mockRestore();
		errorSpy.mockRestore();
	});

	it("defaults log to drop info-level messages", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		resolveOptions().log("info", "informational");
		expect(warnSpy).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
		warnSpy.mockRestore();
		errorSpy.mockRestore();
	});
});

describe("resolveTimeoutMs", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("uses the UserPromptSubmit default when no override is set", () => {
		expect(resolveTimeoutMs(true, undefined)).toBe(USER_PROMPT_SUBMIT_TIMEOUT_MS);
	});

	it("uses the general hook default when no override is set", () => {
		expect(resolveTimeoutMs(false, undefined)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
	});

	it("applies an override uniformly regardless of event type", () => {
		expect(resolveTimeoutMs(true, 1234)).toBe(1234);
		expect(resolveTimeoutMs(false, 1234)).toBe(1234);
	});

	it("falls back to the default when the override is not a positive number", () => {
		expect(resolveTimeoutMs(false, Number.NaN)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
		expect(resolveTimeoutMs(false, -5)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
		expect(resolveTimeoutMs(false, 0)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
	});

	it("falls back to the default when the override exceeds the largest timer delay", () => {
		expect(resolveTimeoutMs(false, MAX_TIMER_DELAY_MS + 1)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
	});

	it("falls back to the default when the override is not an integer", () => {
		expect(resolveTimeoutMs(false, 1.5)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
	});

	it("accepts the largest timer delay as the override", () => {
		expect(resolveTimeoutMs(false, MAX_TIMER_DELAY_MS)).toBe(MAX_TIMER_DELAY_MS);
	});

	it("ignores TASKFLOW_CC_HOOK_TIMEOUT_MS in the process environment", () => {
		vi.stubEnv("TASKFLOW_CC_HOOK_TIMEOUT_MS", "1234");
		expect(resolveTimeoutMs(false, undefined)).toBe(DEFAULT_HOOK_TIMEOUT_MS);
		expect(resolveTimeoutMs(true, undefined)).toBe(USER_PROMPT_SUBMIT_TIMEOUT_MS);
	});
});

describe("resolveAgentToolTimeoutMs", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("is 600 seconds by default, and the default is also the upper bound", () => {
		expect(resolveAgentToolTimeoutMs(undefined)).toBe(600_000);
		expect(DEFAULT_AGENT_TOOL_TIMEOUT_MS).toBe(600_000);
		expect(MAX_AGENT_TOOL_TIMEOUT_MS).toBe(600_000);
	});

	it("applies an override below the upper bound", () => {
		expect(resolveAgentToolTimeoutMs(1500)).toBe(1500);
		expect(resolveAgentToolTimeoutMs(1)).toBe(1);
	});

	it("accepts the upper bound itself", () => {
		expect(resolveAgentToolTimeoutMs(600_000)).toBe(600_000);
	});

	it("cuts an override above the upper bound to it, however large", () => {
		expect(resolveAgentToolTimeoutMs(600_001)).toBe(600_000);
		expect(resolveAgentToolTimeoutMs(MAX_TIMER_DELAY_MS + 1)).toBe(600_000);
	});

	it("falls back to the default when the override is not a positive integer", () => {
		for (const bad of [Number.NaN, -5, 0, 1.5, Number.POSITIVE_INFINITY]) {
			expect(resolveAgentToolTimeoutMs(bad), String(bad)).toBe(DEFAULT_AGENT_TOOL_TIMEOUT_MS);
		}
	});

	it("ignores TASKFLOW_AGENT_TOOL_TIMEOUT_MS in the process environment", () => {
		vi.stubEnv("TASKFLOW_AGENT_TOOL_TIMEOUT_MS", "2500");
		expect(resolveAgentToolTimeoutMs(undefined)).toBe(DEFAULT_AGENT_TOOL_TIMEOUT_MS);
		expect(resolveAgentToolTimeoutMs(900)).toBe(900);
	});
});
