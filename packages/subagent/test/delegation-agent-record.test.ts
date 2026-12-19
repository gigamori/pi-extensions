import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DelegationContract, type DelegationPolicy, delegationSettings } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDelegationContractTool, delegationEnvironment } from "../src/delegation.js";
import type { AgentScope } from "../src/types.js";

const models = ["worker-1"].map((id) => ({
	id,
	provider: "test",
	api: "test",
	name: id,
	reasoning: true,
	thinkingLevels: ["off", "low", "high"],
})) as unknown as Model<any>[];

let root: string;
let userAgents: string;
let projectAgents: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	const tmp = join(process.cwd(), "tmp");
	mkdirSync(tmp, { recursive: true });
	root = realpathSync(mkdtempSync(join(tmp, "delegation-agent-record-")));
	userAgents = join(root, "agent", "agents");
	projectAgents = join(root, "project", ".pi", "agents");
	mkdirSync(userAgents, { recursive: true });
	mkdirSync(projectAgents, { recursive: true });
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function writeAgent(dir: string, name: string, extra: string) {
	const file = join(dir, `${name}.md`);
	writeFileSync(file, `---\nname: ${name}\ndescription: ${name} role\n${extra}---\nBody.\n`);
	return file;
}

function setup(options: { trusted?: boolean; defaultScope?: AgentScope | (() => AgentScope) } = {}) {
	const cwd = join(root, "project");
	const policy: DelegationPolicy = {
		scope: "agent-record-test-host",
		routes: { native: { state: "available", reason: "agent record test entry" } },
		settings: delegationSettings({}),
		explicitModels: { source: "registry" },
		constraints: {
			cwd,
			nested: false,
			depthLimit: 2,
			maxParallelTasks: 8,
			maxConcurrency: 4,
			maxTimeoutSeconds: 2147483,
			defaultTimeoutSeconds: null,
			stopGraceSeconds: 30,
			skills: "enabled",
			tools: "agent-declaration-clamp",
		},
	};
	const ctx = {
		cwd,
		sessionManager: { getSessionId: () => "parent" },
		isProjectTrusted: () => options.trusted ?? true,
		thinkingLevel: "low",
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
		},
	} as unknown as ExtensionContext;
	const contract = new DelegationContract(() => policy);
	return { ctx, contract, tool: createDelegationContractTool(contract, options.defaultScope) };
}

async function resolve(
	{ tool, ctx }: ReturnType<typeof setup>,
	agent: string,
	extra: { agentScope?: AgentScope; request?: Record<string, unknown> } = {},
) {
	const output = await tool.execute(
		"resolve",
		{
			operation: "resolve",
			agent,
			requiredEffort: "pro",
			request: extra.request ?? { model: "worker-1" },
			...(extra.agentScope ? { agentScope: extra.agentScope } : {}),
		} as any,
		undefined,
		undefined,
		ctx,
	);
	const text = JSON.parse((output.content[0] as { text: string }).text);
	expect((output.details as any).result).toEqual(text.result);
	return text.result;
}

describe("delegation_contract resolve agent record", () => {
	it("describes a user-file agent as declared, beside unchanged resolution fields", async () => {
		const file = writeAgent(userAgents, "worker", 'tools: read, Bash(git:*)\nmodel: "opus, sonnet"\n');
		const host = setup();
		const result = await resolve(host, "worker");
		expect(result.agent).toEqual({
			name: "worker",
			source: "user",
			filePath: file,
			tools: ["read", "Bash(git:*)"],
			disallowedTools: null,
			model: ["opus", "sonnet"],
			scope: { requested: "user", effective: "user", projectTrusted: true },
		});
		const direct = JSON.parse(
			JSON.stringify(host.contract.resolve(delegationEnvironment(host.ctx), { model: "worker-1" }, "pro")),
		);
		const { agent: _agent, ...resolution } = result;
		expect(resolution).toEqual(direct);
		expect(result.state).toBe("resolved");
		expect(typeof result.resolutionRef).toBe("string");
	});

	it("returns the project definition that replaces a same-named user agent under both in a trusted workspace", async () => {
		writeAgent(userAgents, "worker", "tools: read\n");
		const projectFile = writeAgent(projectAgents, "worker", "tools: write\ndisallowedTools: bash\n");
		const result = await resolve(setup({ trusted: true }), "worker", { agentScope: "both" });
		expect(result.agent).toMatchObject({
			source: "project",
			filePath: projectFile,
			tools: ["write"],
			disallowedTools: ["bash"],
			scope: { requested: "both", effective: "both", projectTrusted: true },
		});
	});

	it("returns the user definition and shows the downgrade for the same call in an untrusted workspace", async () => {
		const userFile = writeAgent(userAgents, "worker", "tools: read\n");
		writeAgent(projectAgents, "worker", "tools: write\n");
		const result = await resolve(setup({ trusted: false }), "worker", { agentScope: "both" });
		expect(result.agent).toMatchObject({
			source: "user",
			filePath: userFile,
			tools: ["read"],
			scope: { requested: "both", effective: "user", projectTrusted: false },
		});
	});

	it("never returns a project-only agent in an untrusted workspace", async () => {
		writeAgent(projectAgents, "local-only", "tools: read\n");
		await expect(resolve(setup({ trusted: false }), "local-only", { agentScope: "project" })).rejects.toThrow(
			"Unknown agent: local-only",
		);
	});

	it("marks the host general-purpose as built-in with no file and nothing declared", async () => {
		const result = await resolve(setup(), "general-purpose");
		expect(result.agent).toEqual({
			name: "general-purpose",
			source: "built-in",
			filePath: null,
			tools: null,
			disallowedTools: null,
			model: null,
			scope: { requested: "user", effective: "user", projectTrusted: true },
		});
	});

	it("treats a user general-purpose file as that file, not the built-in", async () => {
		const file = writeAgent(userAgents, "general-purpose", "tools: read\nmodel: worker-1\n");
		const result = await resolve(setup(), "general-purpose");
		expect(result.agent).toMatchObject({ source: "user", filePath: file, tools: ["read"], model: ["worker-1"] });
	});

	it("tells an absent tools key from an explicit empty list and a non-empty list in the returned JSON", async () => {
		writeAgent(userAgents, "absent", "");
		writeAgent(userAgents, "blank", 'tools: ""\n');
		writeAgent(userAgents, "empty", "tools: []\ndisallowedTools: []\n");
		writeAgent(userAgents, "listed", "tools: [read, grep]\ndisallowedTools: [write]\n");
		const host = setup();
		const absent = (await resolve(host, "absent")).agent;
		const blank = (await resolve(host, "blank")).agent;
		const empty = (await resolve(host, "empty")).agent;
		const listed = (await resolve(host, "listed")).agent;
		expect(Object.hasOwn(absent, "tools")).toBe(true);
		expect(absent.tools).toBeNull();
		expect(absent.disallowedTools).toBeNull();
		expect(blank.tools).toBeNull();
		expect(empty.tools).toEqual([]);
		expect(empty.disallowedTools).toEqual([]);
		expect(listed.tools).toEqual(["read", "grep"]);
		expect(listed.disallowedTools).toEqual(["write"]);
	});

	it("carries the record whatever the resolution state", async () => {
		writeAgent(userAgents, "worker", "tools: read\n");
		const result = await resolve(setup(), "worker", { request: { model: "not-in-catalog" } });
		expect(result.state).not.toBe("resolved");
		expect(result.resolutionRef).toBeUndefined();
		expect(result.agent).toMatchObject({ name: "worker", source: "user", tools: ["read"] });
	});

	it("reports the tool default scope when agentScope is omitted", async () => {
		writeAgent(userAgents, "worker", "");
		const result = await resolve(setup({ defaultScope: "both" }), "worker");
		expect(result.agent.scope).toEqual({ requested: "both", effective: "both", projectTrusted: true });
	});

	it("asks a default scope function at each call that omits agentScope", async () => {
		writeAgent(userAgents, "worker", "");
		let scope: AgentScope = "project";
		const host = setup({ defaultScope: () => scope });
		await expect(resolve(host, "worker")).rejects.toThrow("Unknown agent: worker");
		scope = "both";
		const result = await resolve(host, "worker");
		expect(result.agent.scope).toEqual({ requested: "both", effective: "both", projectTrusted: true });
		const explicit = await resolve(host, "worker", { agentScope: "user" });
		expect(explicit.agent.scope.requested).toBe("user");
	});

	it("leaves observe without an agent record", async () => {
		const { tool, ctx } = setup();
		const observed = (await tool.execute("observe", { operation: "observe" }, undefined, undefined, ctx)).details as any;
		expect(observed.result).not.toHaveProperty("agent");
	});
});
