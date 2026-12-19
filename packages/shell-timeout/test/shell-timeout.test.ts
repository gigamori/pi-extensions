import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import defaultExtension, {
	createShellTimeoutExtension,
	loadShellTimeoutConfig,
	resolveShellTimeout,
	type ShellTimeoutOptions,
	shellTimeoutConfigPath,
} from "../src/index.js";

type Handler = (event: any) => Promise<unknown>;

const register = (factory: (pi: any) => void) => {
	const handlers = new Map<string, Handler>();
	factory({
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
		},
	});
	return handlers;
};

const call = async (handler: Handler, toolName: string, input: Record<string, unknown>) => {
	const event = { type: "tool_call", toolCallId: "c1", toolName, input };
	const result = await handler(event);
	return { input: event.input, result };
};

let agentDir: string;

const writeConfig = (content: string | object) => {
	const file = shellTimeoutConfigPath(agentDir);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};

const handlerFor = (options: ShellTimeoutOptions = {}) => {
	const handlers = register(createShellTimeoutExtension({ agentDir, log: () => {}, ...options }));
	const handler = handlers.get("tool_call");
	if (!handler) throw new Error("tool_call handler not registered");
	return handler;
};

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "shell-timeout-test-"));
});

afterEach(() => {
	rmSync(agentDir, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

describe("resolveShellTimeout", () => {
	it("gives a missing timeout the limit", () => {
		expect(resolveShellTimeout(undefined, 600)).toBe(600);
		expect(resolveShellTimeout(null, 600)).toBe(600);
	});

	it("cuts a timeout above the limit back to it, Infinity included", () => {
		expect(resolveShellTimeout(601, 600)).toBe(600);
		expect(resolveShellTimeout(2147483, 600)).toBe(600);
		expect(resolveShellTimeout(Number.POSITIVE_INFINITY, 600)).toBe(600);
	});

	it("keeps a timeout up to the limit", () => {
		expect(resolveShellTimeout(1, 600)).toBe(1);
		expect(resolveShellTimeout(30, 600)).toBe(30);
		expect(resolveShellTimeout(600, 600)).toBe(600);
	});

	it("returns values the tool rejects as they are instead of replacing them", () => {
		expect(resolveShellTimeout(0, 600)).toBe(0);
		expect(resolveShellTimeout(-5, 600)).toBe(-5);
		expect(resolveShellTimeout(Number.NaN, 600)).toBeNaN();
		expect(resolveShellTimeout("900", 600)).toBe("900");
	});
});

describe("tool_call handler, enabled by the config file", () => {
	beforeEach(() => writeConfig({ enabled: true }));

	it("registers only a tool_call handler", () => {
		const handlers = register(createShellTimeoutExtension({ agentDir, log: () => {} }));
		expect([...handlers.keys()]).toEqual(["tool_call"]);
	});

	it.each(["bash", "powershell"])("gives a %s call with no timeout 600", async (tool) => {
		const handler = handlerFor();
		const { input, result } = await call(handler, tool, { command: "make" });
		expect(input).toEqual({ command: "make", timeout: 600 });
		expect(result).toBeUndefined();
	});

	it.each(["bash", "powershell"])("cuts a %s timeout above 600 to 600", async (tool) => {
		const handler = handlerFor();
		expect((await call(handler, tool, { command: "make", timeout: 3600 })).input.timeout).toBe(600);
		expect((await call(handler, tool, { command: "make", timeout: 601 })).input.timeout).toBe(600);
		expect((await call(handler, tool, { command: "make", timeout: 2147483 })).input.timeout).toBe(600);
	});

	it.each(["bash", "powershell"])("leaves a %s timeout of 600 or less alone", async (tool) => {
		const handler = handlerFor();
		expect((await call(handler, tool, { command: "make", timeout: 600 })).input.timeout).toBe(600);
		expect((await call(handler, tool, { command: "make", timeout: 45 })).input.timeout).toBe(45);
		expect((await call(handler, tool, { command: "make", timeout: 0.5 })).input.timeout).toBe(0.5);
	});

	it("does not touch other tools, even one that has a timeout argument", async () => {
		const handler = handlerFor();
		expect((await call(handler, "read", { path: "a.txt" })).input).toEqual({ path: "a.txt" });
		expect((await call(handler, "custom_tool", { timeout: 99999 })).input).toEqual({ timeout: 99999 });
		expect((await call(handler, "custom_tool", { command: "x" })).input).toEqual({ command: "x" });
	});

	it("takes seconds from the file as both the default and the limit", async () => {
		writeConfig({ enabled: true, seconds: 5 });
		const handler = handlerFor();
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(5);
		expect((await call(handler, "bash", { command: "x", timeout: 60 })).input.timeout).toBe(5);
		expect((await call(handler, "bash", { command: "x", timeout: 3 })).input.timeout).toBe(3);
	});

	it("rereads the file on every call", async () => {
		const handler = handlerFor();
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(600);
		writeConfig({ enabled: true, seconds: 7 });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(7);
		writeConfig({ enabled: false });
		expect((await call(handler, "bash", { command: "x" })).input).toEqual({ command: "x" });
	});
});

describe("tool_call handler, not enabled", () => {
	it("does not rewrite when there is no config file", async () => {
		const handler = handlerFor();
		expect((await call(handler, "bash", { command: "x" })).input).toEqual({ command: "x" });
		expect((await call(handler, "powershell", { command: "x", timeout: 99999 })).input.timeout).toBe(99999);
	});

	it("does not rewrite when the file says enabled: false or leaves enabled out", async () => {
		writeConfig({ enabled: false, seconds: 5 });
		expect((await call(handlerFor(), "bash", { command: "x", timeout: 99999 })).input.timeout).toBe(99999);
		writeConfig({ seconds: 5 });
		expect((await call(handlerFor(), "bash", { command: "x" })).input).toEqual({ command: "x" });
	});
});

describe("tool_call handler, options from the host", () => {
	it("rewrites with enabled: true although the file is absent or says false", async () => {
		const handler = handlerFor({ enabled: true });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(600);
		writeConfig({ enabled: false });
		expect((await call(handler, "bash", { command: "x", timeout: 9000 })).input.timeout).toBe(600);
		expect((await call(handler, "powershell", { command: "x" })).input.timeout).toBe(600);
	});

	it("does not rewrite with enabled: false although the file says true", async () => {
		writeConfig({ enabled: true });
		const handler = handlerFor({ enabled: false });
		expect((await call(handler, "bash", { command: "x", timeout: 9000 })).input.timeout).toBe(9000);
	});

	it("takes a short seconds option for a test run and ignores the file's seconds", async () => {
		writeConfig({ enabled: false, seconds: 300 });
		const handler = handlerFor({ enabled: true, seconds: 2 });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(2);
		expect((await call(handler, "bash", { command: "x", timeout: 100 })).input.timeout).toBe(2);
		expect((await call(handler, "bash", { command: "x", timeout: 1 })).input.timeout).toBe(1);
	});

	it("takes seconds from the file when only enabled is given", async () => {
		writeConfig({ seconds: 9 });
		const handler = handlerFor({ enabled: true });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(9);
	});

	it("reads no file when both options are given", async () => {
		const log = vi.fn();
		writeConfig("{ not json");
		const handler = handlerFor({ enabled: true, seconds: 4, log });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(4);
		expect(log).not.toHaveBeenCalled();
	});

	it("falls back to the file's seconds and warns once for an invalid seconds option", async () => {
		const log = vi.fn();
		writeConfig({ seconds: 20 });
		const handler = handlerFor({ enabled: true, seconds: -1, log });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(20);
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(20);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("[shell-timeout]");
		expect(log.mock.calls[0][0]).toContain("seconds option");
	});
});

describe("tool_call handler, maxSeconds from the host", () => {
	it("cuts the file's seconds back to maxSeconds, so the file cannot raise the bound", async () => {
		writeConfig({ enabled: false, seconds: 3600 });
		const handler = handlerFor({ enabled: true, maxSeconds: 600 });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(600);
		expect((await call(handler, "bash", { command: "x", timeout: 3000 })).input.timeout).toBe(600);
		expect((await call(handler, "powershell", { command: "x", timeout: 3000 })).input.timeout).toBe(600);
	});

	it("keeps a smaller seconds from the file or the option", async () => {
		writeConfig({ seconds: 30 });
		const fromFile = handlerFor({ enabled: true, maxSeconds: 600 });
		expect((await call(fromFile, "bash", { command: "x" })).input.timeout).toBe(30);
		expect((await call(fromFile, "bash", { command: "x", timeout: 20 })).input.timeout).toBe(20);
		const fromOption = handlerFor({ enabled: true, seconds: 3, maxSeconds: 600 });
		expect((await call(fromOption, "bash", { command: "x" })).input.timeout).toBe(3);
	});

	it("cuts a seconds option above maxSeconds back to it", async () => {
		const handler = handlerFor({ enabled: true, seconds: 5000, maxSeconds: 600 });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(600);
	});

	it("does not apply an invalid maxSeconds and warns once", async () => {
		const log = vi.fn();
		writeConfig({ seconds: 3600 });
		const handler = handlerFor({ enabled: true, maxSeconds: 0, log });
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(3600);
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(3600);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("maxSeconds");
	});
});

describe("loadShellTimeoutConfig", () => {
	const load = (warn: (message: string) => void = () => {}) => loadShellTimeoutConfig(agentDir, warn);

	it("returns the defaults without a warning when the file is missing", () => {
		const warn = vi.fn();
		expect(load(warn)).toEqual({ enabled: false, seconds: 600 });
		expect(warn).not.toHaveBeenCalled();
	});

	it("reads enabled and seconds", () => {
		writeConfig({ enabled: true, seconds: 120 });
		expect(load()).toEqual({ enabled: true, seconds: 120 });
	});

	it("warns and takes the defaults for malformed JSON or a non-object", () => {
		for (const content of ["{ not json", "[]", "7", "null"]) {
			const warn = vi.fn();
			writeConfig(content);
			expect(load(warn)).toEqual({ enabled: false, seconds: 600 });
			expect(warn).toHaveBeenCalledTimes(1);
		}
	});

	it("warns about each invalid field and keeps the other field", () => {
		const warn = vi.fn();
		writeConfig({ enabled: "yes", seconds: 30 });
		expect(load(warn)).toEqual({ enabled: false, seconds: 30 });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("enabled");

		for (const seconds of [0, -1, "60", 2147484, Number.NaN, null]) {
			const w = vi.fn();
			writeConfig({ enabled: true, seconds });
			expect(load(w)).toEqual({ enabled: true, seconds: 600 });
			expect(w).toHaveBeenCalledTimes(1);
			expect(w.mock.calls[0][0]).toContain("seconds");
		}
	});

	it("accepts a seconds value up to the largest one pi's tools accept", () => {
		writeConfig({ seconds: 2147483 });
		expect(load().seconds).toBe(2147483);
	});

	it("places the file under the agent dir's extensions/shell-timeout", () => {
		expect(shellTimeoutConfigPath("/a")).toBe(join("/a", "extensions", "shell-timeout", "config.json"));
	});
});

describe("default export", () => {
	it("reads the config under the agent dir that PI_CODING_AGENT_DIR names", async () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		writeConfig({ enabled: true, seconds: 11 });
		const handlers = register(defaultExtension);
		const handler = handlers.get("tool_call");
		if (!handler) throw new Error("tool_call handler not registered");
		expect((await call(handler, "bash", { command: "x" })).input.timeout).toBe(11);
		expect((await call(handler, "bash", { command: "x", timeout: 100 })).input.timeout).toBe(11);
	});

	it("does not rewrite when that agent dir has no config", async () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const handler = register(defaultExtension).get("tool_call");
		if (!handler) throw new Error("tool_call handler not registered");
		expect((await call(handler, "bash", { command: "x" })).input).toEqual({ command: "x" });
	});
});
