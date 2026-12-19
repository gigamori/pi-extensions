import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import subagentExtension from "../src/index.js";


function createFakePi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const registerToolCalls: Array<{ description: string; parameters: any }> = [];
	const allTools: any[] = [];
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerTool: (tool: { name: string; description: string; parameters: unknown }) => {
			const existing = allTools.findIndex((entry) => entry.name === tool.name);
			if (existing >= 0) allTools[existing] = tool;
			else allTools.push(tool);
			if (tool.name === "subagent") registerToolCalls.push({ description: tool.description, parameters: tool.parameters });
		},
		getActiveTools: () => allTools.map((tool) => tool.name),
		registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.set(name, opts.handler);
		},
	};
	// biome-ignore lint/suspicious/noExplicitAny: minimal ExtensionAPI stand-in
	return { pi: pi as any, handlers, registerToolCalls, allTools, commands };
}

let agentDir: string;
let projectDir: string;
let savedEnv: string | undefined;

beforeAll(() => {
	agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-fake-agentdir-")));
	projectDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-fake-proj-")));
	fs.mkdirSync(path.join(projectDir, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(
		path.join(projectDir, ".pi", "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: Reviews project code changes.\n---\nYou review code.\n",
	);
	savedEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(() => {
	if (savedEnv === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = savedEnv;
	}
	for (const dir of [agentDir, projectDir]) {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
		}
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const file of [
		configFile(agentDir, "subagent"),
		configFile(agentDir, "child-session"),
		configFile(path.join(projectDir, ".pi"), "subagent"),
		configFile(path.join(projectDir, ".pi"), "child-session"),
	]) {
		fs.rmSync(file, { force: true });
	}
});

function configFile(base: string, pkg: string): string {
	return path.join(base, "extensions", pkg, "config.json");
}

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

function writeConfig(scope: string | undefined): void {
	const file = configFile(agentDir, "subagent");
	if (scope === undefined) fs.rmSync(file, { force: true });
	else writeJson(file, { agentScope: scope });
}

function writeWorkspace(pkg: "subagent" | "child-session", value: unknown): void {
	writeJson(configFile(path.join(projectDir, ".pi"), pkg), value);
}

function sessionCtx(trusted: boolean) {
	return {
		cwd: projectDir,
		sessionManager: { getSessionId: () => "parent" },
		isProjectTrusted: () => trusted,
		modelRegistry: {},
		thinkingLevel: "off",
	};
}

async function observe(allTools: any[], trusted = true): Promise<any> {
	const observer = allTools.find((tool) => tool.name === "delegation_contract");
	const result = await observer.execute("observe", { operation: "observe" }, undefined, undefined, sessionCtx(trusted));
	return (result.structuredContent as any).result;
}

const PROFILES = { pro: { candidates: [{ model: "worker", thinking: "medium" }] } };

describe("independent CLI delegation observation", () => {
	it("publishes the active model settings, not unapplied edits on disk", async () => {
		writeConfig(undefined);
		const { pi, allTools } = createFakePi();
		subagentExtension(pi);
		writeJson(configFile(agentDir, "child-session"), { profiles: {
			pro: { candidates: [{ model: "pending-model", thinking: "high" }] },
		} });
		const observer = allTools.find((tool) => tool.name === "delegation_contract");
		const result = await observer.execute("active-settings", { operation: "observe" }, undefined, undefined, {
			cwd: projectDir, sessionManager: { getSessionId: () => "parent" }, isProjectTrusted: () => true,
			modelRegistry: {}, thinkingLevel: "off",
		});
		expect(result.structuredContent).toMatchObject({ result: { settings: { pro: { state: "absent" } } } });
	});
	it("publishes native availability without a permission state or CLI route and without starting a child", async () => {
		writeConfig(undefined);
		const { pi, allTools } = createFakePi();
		subagentExtension(pi);
		const observer = allTools.find((tool) => tool.name === "delegation_contract");
		expect(observer).toBeDefined();
		const result = await observer.execute("observation", { operation: "observe" }, undefined, undefined, {
			cwd: projectDir, sessionManager: { getSessionId: () => "parent" }, isProjectTrusted: () => true,
			modelRegistry: {}, thinkingLevel: "off",
		});
		expect(result.structuredContent).toMatchObject({ operation: "observe", result: {
			settings: { pro: { state: "absent" } },
			routes: { native: { state: "available", reason: "The subagent tool is active in this session." } },
		} });
		const published = (result.structuredContent as any).result;
		expect(published).not.toHaveProperty("state");
		expect(published.routes).not.toHaveProperty("cli");
	});
	it.each([
		["inactive", () => [] as string[], "The subagent tool is not active in this session."],
		["unreadable", () => { throw new Error("not bound"); }, "The session's active tool list could not be read."],
	] as const)("publishes native unavailable with a reason when the tool is %s", async (_label, getActiveTools, reason) => {
		writeConfig(undefined);
		const { pi, allTools } = createFakePi();
		(pi as any).getActiveTools = getActiveTools;
		subagentExtension(pi);
		const observer = allTools.find((tool) => tool.name === "delegation_contract");
		const result = await observer.execute("observation", { operation: "observe" }, undefined, undefined, {
			cwd: projectDir, sessionManager: { getSessionId: () => "parent" }, isProjectTrusted: () => true,
			modelRegistry: {}, thinkingLevel: "off",
		});
		expect((result.structuredContent as any).result.routes.native).toEqual({ state: "unavailable", reason });
	});
});

describe("settings read at session_start", () => {
	it("publishes the workspace profiles of a trusted project, the user's explicit model channel and nesting limits", async () => {
		writeJson(configFile(agentDir, "subagent"), { explicitModels: "registry", nested: true, depthLimit: 1 });
		const { pi, handlers, allTools } = createFakePi();
		subagentExtension(pi);
		const before = await observe(allTools);
		writeWorkspace("child-session", { profiles: PROFILES });
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		const after = await observe(allTools);
		expect(after.settings.pro).toEqual({ state: "configured", candidates: PROFILES.pro });
		expect(after.explicitModels).toEqual({ source: "registry" });
		expect(after.constraints).toMatchObject({ nested: true, depthLimit: 1 });
		expect(after.generation).not.toBe(before.generation);
	});

	it("leaves the workspace files of an untrusted project unread", async () => {
		writeWorkspace("child-session", { profiles: PROFILES });
		writeWorkspace("subagent", { agentScope: "both" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { pi, handlers, allTools } = createFakePi();
		subagentExtension(pi);
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(false));
		const published = await observe(allTools, false);
		expect(published.settings.pro).toEqual({ state: "absent" });
		expect(warn).not.toHaveBeenCalled();
	});

	it("does not publish an explicit model channel from the workspace, and warns about it", async () => {
		writeWorkspace("subagent", { explicitModels: "registry" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { pi, handlers, allTools } = createFakePi();
		subagentExtension(pi);
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect((await observe(allTools)).explicitModels).toBeUndefined();
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[subagent\] explicitModels in .* can be set only in .* — ignored$/));
	});

	it("does not take agentScope or explicitModels from the shared child-session file", async () => {
		writeJson(configFile(agentDir, "child-session"), { agentScope: "both", explicitModels: "registry" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { pi, handlers, allTools, registerToolCalls } = createFakePi();
		subagentExtension(pi);
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect((await observe(allTools)).explicitModels).toBeUndefined();
		expect(registerToolCalls.at(-1)!.description).not.toContain("- reviewer:");
		expect(warn).not.toHaveBeenCalled();
	});

	it("checks the /subagent effort token against the profiles session_start read", async () => {
		writeWorkspace("child-session", { profiles: PROFILES });
		const { pi, handlers, commands } = createFakePi();
		subagentExtension(pi);
		const notifications: string[] = [];
		const run = () =>
			commands.get("subagent")!("effort:pro -- work", {
				...sessionCtx(true),
				ui: {
					notify: (message: string) => notifications.push(message),
					onTerminalInput: () => () => {},
					setStatus: () => {},
				},
			});
		const notConfigured = "Execution effort 'pro' is not configured.";
		await run();
		expect(notifications).toEqual([notConfigured]);
		notifications.length = 0;
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		vi.spyOn(console, "warn").mockImplementation(() => {});
		await run();
		expect(notifications).not.toContain(notConfigured);
	});

	it("resolves agents with the session's agentScope when a resolve call omits it", async () => {
		writeWorkspace("subagent", { agentScope: "project" });
		const { pi, handlers, allTools } = createFakePi();
		subagentExtension(pi);
		const observer = allTools.find((tool) => tool.name === "delegation_contract");
		const resolve = () =>
			observer.execute(
				"resolve",
				{ operation: "resolve", agent: "reviewer", request: { model: "m" }, requiredEffort: "pro" },
				undefined,
				undefined,
				{ ...sessionCtx(true), modelRegistry: { getAvailable: () => [], find: () => undefined } },
			);
		await expect(resolve()).rejects.toThrow("Unknown agent: reviewer");
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		const result = await resolve();
		expect((result.structuredContent as any).result.agent.scope).toEqual({
			requested: "project",
			effective: "project",
			projectTrusted: true,
		});
	});
});

describe("subagent extension — session_start catalog rebuild", () => {
	it("negative leg: no config → activate registers once, session_start re-registers 0 times", () => {
		writeConfig(undefined);
		const { pi, handlers, registerToolCalls } = createFakePi();

		subagentExtension(pi);
		expect(registerToolCalls).toHaveLength(1);

		const sessionStartHandlers = handlers.get("session_start") ?? [];
		expect(sessionStartHandlers).toHaveLength(1);

		const ctx = { cwd: projectDir, isProjectTrusted: () => true };
		sessionStartHandlers[0]!({ type: "session_start", reason: "startup" }, ctx);

		expect(registerToolCalls).toHaveLength(1);
	});

	it("positive leg: agentScope 'both' + trusted project agent → exactly 1 re-register; identical second session_start → no further re-register", () => {
		writeConfig("both");
		const { pi, handlers, registerToolCalls } = createFakePi();

		subagentExtension(pi);
		expect(registerToolCalls, "activate registers the untrusted-cwd catalog (with the downgrade status line) once").toHaveLength(1);

		const handler = (handlers.get("session_start") ?? [])[0]!;
		const ctx = { cwd: projectDir, isProjectTrusted: () => true };

		handler({ type: "session_start", reason: "startup" }, ctx);
		expect(registerToolCalls, "a changed catalog re-registers exactly once").toHaveLength(2);
		expect(registerToolCalls[1]!.description).toContain("- reviewer: Reviews project code changes.");

		handler({ type: "session_start", reason: "reload" }, ctx);
		expect(registerToolCalls, "an unchanged environment must not re-register again").toHaveLength(2);
	});

	it("untrusted leg: agentScope 'both' but untrusted → the activate-time registration already carries the downgrade status line and session_start does not re-register", () => {
		writeConfig("both");
		const { pi, handlers, registerToolCalls } = createFakePi();

		subagentExtension(pi);
		const handler = (handlers.get("session_start") ?? [])[0]!;
		const ctx = { cwd: projectDir, isProjectTrusted: () => false };

		handler({ type: "session_start", reason: "startup" }, ctx);
		expect(registerToolCalls, "the activate-time description already equals the untrusted one, so session_start must not re-register").toHaveLength(1);
		expect(registerToolCalls[0]!.description).toContain(
			"Note: project-local agents (.pi/agents) are excluded from this catalog because the workspace is not trusted.",
		);
		expect(registerToolCalls[0]!.description).not.toContain("- reviewer:");
	});

	it("workspace leg: agentScope 'both' only in the workspace file → one re-register when trusted, none when untrusted", () => {
		writeWorkspace("subagent", { agentScope: "both" });
		const trusted = createFakePi();
		subagentExtension(trusted.pi);
		expect(trusted.registerToolCalls[0]!.description).not.toContain("Note: project-local agents");
		trusted.handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect(trusted.registerToolCalls).toHaveLength(2);
		expect(trusted.registerToolCalls[1]!.description).toContain("- reviewer: Reviews project code changes.");

		const untrusted = createFakePi();
		subagentExtension(untrusted.pi);
		untrusted.handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(false));
		expect(untrusted.registerToolCalls, "an unread workspace file leaves the catalog as registered").toHaveLength(1);
	});

	it("profiles leg: workspace profiles of a trusted project add effort to the parameters and re-register once", () => {
		writeWorkspace("child-session", { profiles: PROFILES });
		const { pi, handlers, registerToolCalls } = createFakePi();
		subagentExtension(pi);
		expect(registerToolCalls[0]!.parameters.properties).not.toHaveProperty("effort");
		const handler = handlers.get("session_start")![0]!;
		handler({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect(registerToolCalls).toHaveLength(2);
		expect(registerToolCalls[1]!.parameters.properties.effort.enum).toEqual(["pro"]);
		handler({ type: "session_start", reason: "reload" }, sessionCtx(true));
		expect(registerToolCalls, "equal parameters and description must not re-register again").toHaveLength(2);
	});

	it("timeout leg: a workspace timeoutSeconds changes the stated delegation limit", () => {
		writeWorkspace("child-session", { timeoutSeconds: 1200 });
		const { pi, handlers, registerToolCalls } = createFakePi();
		subagentExtension(pi);
		expect(registerToolCalls[0]!.description).toContain("delegation limit (3300)");
		handlers.get("session_start")![0]!({ type: "session_start", reason: "startup" }, sessionCtx(true));
		expect(registerToolCalls).toHaveLength(2);
		expect(registerToolCalls[1]!.description).toContain("delegation limit (1200)");
	});

	it("a throwing registerTool inside the handler is caught, not propagated", () => {
		writeConfig("both");
		const { pi, handlers, registerToolCalls } = createFakePi();
		subagentExtension(pi);

		pi.registerTool = () => {
			throw new Error("This extension ctx is stale (simulated)");
		};
		const handler = (handlers.get("session_start") ?? [])[0]!;
		const ctx = { cwd: projectDir, isProjectTrusted: () => true };

		expect(() => handler({ type: "session_start", reason: "startup" }, ctx)).not.toThrow();
		expect(registerToolCalls, "a throwing registerTool leaves only the activate-time registration").toHaveLength(1);
	});
});
