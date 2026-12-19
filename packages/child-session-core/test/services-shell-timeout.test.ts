import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CachedServices, getChildServices } from "../src/services.js";

let root: string;
let cwd: string;
let agentDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function removeTree(dir: string): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt++) {
		rmSync(dir, { recursive: true, force: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (!existsSync(dir)) return;
	}
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-services-shell-timeout-")));
	cwd = join(root, "work");
	agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	await removeTree(root);
});

function writeShellTimeoutConfig(json: unknown): void {
	const dir = join(agentDir, "extensions", "shell-timeout");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify(json));
}

type ToolCallHandler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function toolCallHandlers(services: CachedServices): ToolCallHandler[] {
	return services.resourceLoader
		.getExtensions()
		.extensions.flatMap((extension) => extension.handlers.get("tool_call") ?? []) as ToolCallHandler[];
}

async function callTool(services: CachedServices, toolName: string, input: Record<string, unknown>) {
	const event = { type: "tool_call", toolCallId: "call-1", toolName, input };
	for (const handler of toolCallHandlers(services)) await handler(event, {});
	return input;
}

describe("child services carry the shell timeout", () => {
	it("gives a child's bash and PowerShell calls a 600 s timeout although no setting turns it on", async () => {
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect(await callTool(services, "bash", { command: "ls" })).toEqual({ command: "ls", timeout: 600 });
		expect(await callTool(services, "powershell", { command: "dir" })).toEqual({ command: "dir", timeout: 600 });
	});

	it("cuts a longer timeout to 600 s and keeps a shorter one", async () => {
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect((await callTool(services, "bash", { command: "x", timeout: 3600 })).timeout).toBe(600);
		expect((await callTool(services, "bash", { command: "x", timeout: 30 })).timeout).toBe(30);
	});

	it("leaves the arguments of other tools alone", async () => {
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect(await callTool(services, "read", { path: "a.txt" })).toEqual({ path: "a.txt" });
	});

	it("follows the seconds of the shell-timeout config file, and still applies when it says enabled: false", async () => {
		writeShellTimeoutConfig({ enabled: false, seconds: 20 });
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect((await callTool(services, "bash", { command: "x" })).timeout).toBe(20);
		expect((await callTool(services, "bash", { command: "x", timeout: 90 })).timeout).toBe(20);
	});

	it("caps a child's command at 600 s although the config file's seconds is higher", async () => {
		writeShellTimeoutConfig({ enabled: true, seconds: 3600 });
		const services = await getChildServices(new Map(), { cwd, systemPrompt: "child" });
		expect((await callTool(services, "bash", { command: "x" })).timeout).toBe(600);
		expect((await callTool(services, "powershell", { command: "x", timeout: 3000 })).timeout).toBe(600);
	});

	it("is added next to the factories the caller passes, not instead of them", async () => {
		const seen: string[] = [];
		const own = (pi: { on: (event: string, handler: () => void) => void }) => {
			seen.push("own factory loaded");
			pi.on("tool_call", () => {
				seen.push("own handler");
			});
		};
		const services = await getChildServices(new Map(), {
			cwd,
			systemPrompt: "child",
			extensionFactories: [own as never],
		});
		const input = await callTool(services, "bash", { command: "x" });
		expect(seen).toEqual(["own factory loaded", "own handler"]);
		expect(input.timeout).toBe(600);
	});

	it("applies to a bundle taken from the cache as well", async () => {
		const cache = new Map<string, CachedServices>();
		const first = await getChildServices(cache, { cwd, systemPrompt: "child" });
		const second = await getChildServices(cache, { cwd, systemPrompt: "child" });
		expect(second).toBe(first);
		expect((await callTool(second, "bash", { command: "x" })).timeout).toBe(600);
	});
});
