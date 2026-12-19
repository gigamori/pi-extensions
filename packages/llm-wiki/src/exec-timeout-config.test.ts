import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
	execLlmwiki: vi.fn(),
	createExecBridge: vi.fn(),
	resolveRoot: vi.fn(),
	toggleGet: vi.fn(),
	toggleSet: vi.fn(),
}));

vi.mock("./exec-bridge.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./exec-bridge.js")>()),
	...bridge,
}));

const { createLlmWiki } = await import("./index.js");
const { DEFAULT_EXEC_TIMEOUT_MS } = await import("./exec-bridge.js");

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
interface Tool {
	name: string;
	execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<unknown>;
}

let root: string;
let agentDir: string;
let cwd: string;
let sidCounter = 0;

function writeJson(filePath: string, body: unknown): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, JSON.stringify(body), "utf-8");
}

function writeGlobal(body: unknown): void {
	writeJson(join(agentDir, "extensions", "llm-wiki", "config.json"), body);
}

function writeWorkspace(body: unknown): void {
	writeJson(join(cwd, CONFIG_DIR_NAME, "extensions", "llm-wiki", "config.json"), body);
}

function register(opts: { execTimeoutMs?: number } = {}) {
	const handlers = new Map<string, Handler>();
	const tools: Tool[] = [];
	const pi = {
		registerTool: vi.fn((tool: Tool) => {
			tools.push(tool);
		}),
		sendMessage: vi.fn(),
		on: vi.fn((event: string, handler: Handler) => {
			if (!handlers.has(event)) handlers.set(event, handler);
		}),
	} as unknown as ExtensionAPI;
	createLlmWiki({ ...opts, agentDir })(pi);
	const tool = (name: string): Tool => {
		const found = tools.find((t) => t.name === name);
		if (!found) throw new Error(`${name} was not registered`);
		return found;
	};
	return { handlers, tool };
}

function ctxOf(trusted: boolean, sid = `sid-timeout-${++sidCounter}`) {
	return { cwd, isProjectTrusted: () => trusted, sessionManager: { getSessionId: () => sid } };
}

const userRun = {
	type: "before_agent_start",
	messageType: "user",
	prompt: "q",
	systemPrompt: "",
	systemPromptOptions: {},
};

async function initTimeout(tool: Tool, ctx: unknown): Promise<number> {
	bridge.execLlmwiki.mockClear();
	await tool.execute("t", { root: "C:/w", scope: "pj" }, undefined, undefined, ctx);
	return bridge.execLlmwiki.mock.calls[0]![2].timeoutMs;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "llm-wiki-timeout-"));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	bridge.execLlmwiki.mockReset().mockResolvedValue({ exitCode: 0, stdout: "ok\n", stderr: "" });
	bridge.createExecBridge.mockReset().mockImplementation(() => ({
		exec: async () => ({ exitCode: 0, stdout: "/root\npj\n", stderr: "" }),
	}));
	bridge.resolveRoot.mockReset().mockResolvedValue({ root: "/root", scope: "pj" });
	bridge.toggleGet.mockReset().mockResolvedValue("on");
	bridge.toggleSet.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe("llmwiki subprocess timeout without a host value", () => {
	it("uses the default when no config file exists", async () => {
		const { tool } = register();
		expect(await initTimeout(tool("wiki_init"), ctxOf(true))).toBe(DEFAULT_EXEC_TIMEOUT_MS);
	});

	it("re-reads the config file on every tool call", async () => {
		const { tool } = register();
		writeGlobal({ execTimeoutMs: 4321 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(4321);
		writeGlobal({ execTimeoutMs: 5432 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(5432);
	});

	it("applies the workspace value only when the call's ctx reports a trusted project", async () => {
		const { tool } = register();
		writeGlobal({ execTimeoutMs: 4321 });
		writeWorkspace({ execTimeoutMs: 7 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(true))).toBe(7);
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(4321);
	});

	it("passes the resolved value to wiki_write", async () => {
		const { tool } = register();
		writeGlobal({ execTimeoutMs: 4321 });
		await tool("wiki_write").execute(
			"t",
			{ root: "C:/w", origin: "fe_b", txn: "tok", pages: [] },
			undefined,
			undefined,
			ctxOf(false),
		);
		expect(bridge.execLlmwiki.mock.calls[0]![2].timeoutMs).toBe(4321);
	});

	it("builds the session bridge with the value at session start and resolves again in each handler", async () => {
		const { handlers } = register();
		const ctx = ctxOf(true);
		writeGlobal({ execTimeoutMs: 4321 });
		await handlers.get("before_agent_start")?.(userRun, ctx);
		expect(bridge.createExecBridge).toHaveBeenCalledTimes(1);
		expect(bridge.createExecBridge.mock.calls[0]![1]).toBe(4321);
		expect(bridge.toggleGet.mock.calls[0]![2]).toBe(4321);

		writeWorkspace({ execTimeoutMs: 6543 });
		await handlers.get("before_agent_start")?.(userRun, ctx);
		expect(bridge.createExecBridge, "the session state is created once").toHaveBeenCalledTimes(1);
		expect(bridge.toggleGet.mock.calls[1]![2]).toBe(6543);
	});

	it("passes the resolved value to the toggle subprocesses of the input handler", async () => {
		const { handlers } = register();
		const ctx = ctxOf(false, "sid-input-toggle");
		writeGlobal({ execTimeoutMs: 4321 });
		await handlers.get("input")?.({ type: "input", text: "wiki:off please", source: "interactive" }, ctx);
		expect(bridge.createExecBridge.mock.calls[0]![1]).toBe(4321);
		expect(bridge.resolveRoot).toHaveBeenCalledWith(cwd, 4321, "sid-input-toggle");
		expect(bridge.toggleSet).toHaveBeenCalledWith("/root", "sid-input-toggle", "off", 4321);
	});

	it("warns once per distinct problem although the file is read on every call", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { tool } = register();
		writeGlobal({ execTimeoutMs: 0 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(DEFAULT_EXEC_TIMEOUT_MS);
		const configWarnings = warn.mock.calls.filter((args) => String(args[0]).includes("execTimeoutMs"));
		expect(configWarnings).toHaveLength(1);
		expect(String(configWarnings[0]![0])).toMatch(/^\[llm-wiki\] invalid execTimeoutMs/);
	});
});

describe("llmwiki subprocess timeout fixed by the host", () => {
	it("ignores the config files when the host passes execTimeoutMs", async () => {
		const { tool, handlers } = register({ execTimeoutMs: 999 });
		writeGlobal({ execTimeoutMs: 4321 });
		writeWorkspace({ execTimeoutMs: 7 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(true))).toBe(999);
		await handlers.get("before_agent_start")?.(userRun, ctxOf(true));
		expect(bridge.createExecBridge.mock.calls[0]![1]).toBe(999);
		expect(bridge.toggleGet.mock.calls[0]![2]).toBe(999);
	});

	it("clamps an invalid host value to the default instead of reading the config files", async () => {
		const { tool } = register({ execTimeoutMs: 0 });
		writeGlobal({ execTimeoutMs: 4321 });
		expect(await initTimeout(tool("wiki_init"), ctxOf(false))).toBe(DEFAULT_EXEC_TIMEOUT_MS);
	});
});
