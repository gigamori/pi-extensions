import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { getChildServices } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSubagentServicesKey, createSubagentTool } from "../src/subagent.js";

const state = vi.hoisted(() => ({
	created: [] as any[],
	servicesCalls: [] as Array<{ loadSkills: unknown }>,
}));

vi.mock("../src/agents.js", () => ({
	discoverAgents: () => ({
		agents: [{ name: "worker", description: "Test worker", systemPrompt: "role", source: "user", filePath: "worker.md" }],
		projectAgentsDir: null,
	}),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	return {
		...core,
		getChildServices: async (cache: Map<string, any>, opts: any) => {
			state.servicesCalls.push({ loadSkills: opts.loadSkills });
			return core.getChildServices(cache, opts);
		},
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		state.created.push(args);
		const manager = args.sessionManager;
		const listeners = new Set<(event: any) => void>();
		const session: any = {
			sessionId: manager.getSessionId(),
			sessionFile: manager.getSessionFile(),
			sessionManager: manager,
			model: args.model,
			thinkingLevel: args.thinkingLevel,
			state: { messages: [] },
			subscribe: (listener: (event: any) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abortBranchSummary: () => {},
			abortBash: () => {},
			abort: async () => {},
			getAllTools: () => [],
			getToolDefinition: () => undefined,
			getActiveToolNames: () => [],
			setActiveToolsByName: () => {},
			prompt: async () => {
				for (const listener of listeners) listener({ type: "agent_start" });
				const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { totalTokens: 0 } };
				for (const listener of listeners) listener({ type: "message_end", message });
			},
		};
		return { session };
	},
}));

let root: string;
let cwd: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function writeSkill(base: string, name: string): void {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: fixture skill ${name}\n---\nBody of ${name}.\n`);
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-skills-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeSkill(join(agentDir, "skills"), "user-fixture");
	writeSkill(join(cwd, ".pi", "skills"), "project-fixture");
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	state.created.length = 0;
	state.servicesCalls.length = 0;
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	for (let attempt = 0; attempt < 10 && existsSync(root); attempt++) {
		rmSync(root, { recursive: true, force: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
});

function skillNames(services: any): string[] {
	return services.resourceLoader
		.getSkills()
		.skills.map((skill: { name: string }) => skill.name)
		.sort();
}

describe("a subagent child loads skills; other child-session consumers do not", () => {
	it("hands the child a bundle whose loader holds the fixture skills, while a consumer that sets nothing gets none", async () => {
		const cache = new Map<string, any>();
		const tool = createSubagentTool(
			{ contextMode: "none", nested: false, depthLimit: 2, childExtensions: { entries: [], defaultAll: false } },
			0,
			cache,
		);
		const ctx = {
			cwd,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "root-run" },
			model: { id: "fixture-model", provider: "fixture", api: "anthropic-messages" },
			modelRegistry: {},
			thinkingLevel: "low",
		};
		const result: any = await tool.execute("call", { operation: "run", agent: "worker", task: "hi" }, undefined, undefined, ctx as any);
		expect(result.content[0].text).toContain("ok");
		expect(result.content[0].text).not.toContain("outcome=error");

		expect(state.servicesCalls).toEqual([{ loadSkills: true }]);
		expect(state.created).toHaveLength(1);
		const topLevel = skillNames(await createAgentSessionServices({ cwd }));
		expect(topLevel, "the fixture must be visible to a top-level session").toEqual(expect.arrayContaining(["project-fixture", "user-fixture"]));
		expect(skillNames(state.created[0].services), "the child sees what a top-level session in this cwd sees").toEqual(topLevel);
		expect([...cache.keys()], "the child bundle sits under the key a stop_unconfirmed cleanup deletes").toEqual([
			buildSubagentServicesKey(cwd, "role", [], true),
		]);

		const other = await getChildServices(new Map(), { cwd, systemPrompt: "role" });
		expect(skillNames(other), "same cwd, same agent dir, same fixture: the difference is the caller's choice").toEqual([]);
	});
});
