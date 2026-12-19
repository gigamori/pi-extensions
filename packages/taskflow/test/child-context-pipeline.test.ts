import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { type CachedServices, getChildServices, terminateChildSession } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_MARKER_CUSTOM_TYPE } from "../src/agent-marker.js";
import { createTaskflowExtension } from "../src/index.js";

const HAS_UV = spawnSync("uv", ["--version"], { shell: false }).status === 0;
const TIMEOUT_MS = 60_000;
const PROJECT = "demo-project";
const RULES_MARKER = "rules marker line";
const HEADER = `[Project Context: ${PROJECT}]`;

let root: string;
let cwd: string;
let providerCount = 0;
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

function stateDir(): string {
	return join(cwd, "_projects", "_state");
}

function stateSnapshot(): [string, string][] {
	return readdirSync(stateDir())
		.sort()
		.map((name) => [name, readFileSync(join(stateDir(), name), "utf-8")]);
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "taskflow-child-context-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	const project = join(cwd, "_projects", PROJECT);
	mkdirSync(stateDir(), { recursive: true });
	mkdirSync(project, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(project, "index.md"), `# ${PROJECT}\n\nindex marker line\n`, "utf-8");
	writeFileSync(join(project, "rules.md"), `---\ninject_every_turn: false\n---\n\n# Rules\n\n- ${RULES_MARKER}\n`, "utf-8");
	writeFileSync(join(stateDir(), "33333333-3333-7333-8333-333333333301.json"), JSON.stringify({ project: "other" }));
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

function recorded(requests: string[]): FauxResponseStep {
	return (context) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("child-reply");
	};
}

function taskflowMessages(session: AgentSession): { customType: string; display: unknown }[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message")
		.map((entry) => entry as { customType?: string; display?: unknown })
		.filter((entry) => (entry.customType ?? "").startsWith("taskflow"))
		.map((entry) => ({ customType: entry.customType ?? "", display: entry.display }));
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

async function runChild(prompt: string, startedByAgentTool: boolean) {
	const cache = new Map<string, CachedServices>();
	const services = await getChildServices(cache, {
		cwd,
		systemPrompt: "",
		extensionFactories: [createTaskflowExtension({ mode: "child-ledger", log: () => {} })],
	});
	providerCount += 1;
	const faux = fauxProvider({
		provider: `faux-child-context-${providerCount}`,
		api: `faux-child-context-api-${providerCount}`,
	});
	services.modelRuntime.registerNativeProvider(faux.provider);
	const sessionManager = SessionManager.inMemory(cwd);
	if (startedByAgentTool) {
		sessionManager.appendCustomEntry(AGENT_MARKER_CUSTOM_TYPE, { name: "project-router" });
	}
	const { session } = await createAgentSessionFromServices({ services, model: faux.getModel(), sessionManager });
	try {
		const requests: string[] = [];
		faux.setResponses([recorded(requests)]);
		await session.prompt(prompt);
		return { messages: taskflowMessages(session), requests, sessionId: session.sessionId };
	} finally {
		await terminateChildSession(session, session.sessionId);
	}
}

describe.skipIf(!HAS_UV)("child_context.py through a child-ledger child session", { timeout: TIMEOUT_MS }, () => {
	it("keeps an undisplayed taskflow-child-context message in the session and sends it with the prompt", async () => {
		const before = stateSnapshot();
		const child = await runChild(`Task: pj:${PROJECT}\nSummarize the project.`, false);
		expect(child.messages).toEqual([{ customType: "taskflow-child-context", display: false }]);
		expect(child.requests).toHaveLength(1);
		expect(occurrences(child.requests[0] ?? "", HEADER)).toBe(1);
		expect(occurrences(child.requests[0] ?? "", RULES_MARKER)).toBe(1);
		expect(stateSnapshot(), "the child leaves _projects/_state as it was").toEqual(before);
		expect(readdirSync(stateDir()).filter((name) => name.startsWith(child.sessionId))).toEqual([]);
	});

	it("adds nothing to a child whose prompt names no project", async () => {
		const before = stateSnapshot();
		const child = await runChild("Task: Summarize the project.", false);
		expect(child.messages).toEqual([]);
		expect(occurrences(child.requests[0] ?? "", HEADER)).toBe(0);
		expect(stateSnapshot()).toEqual(before);
	});

	it("adds nothing to a child session that holds the Agent tool marker, even when its prompt names a project", async () => {
		const before = stateSnapshot();
		const child = await runChild(`Task: pj:${PROJECT}\nRoute.`, true);
		expect(child.messages).toEqual([]);
		expect(occurrences(child.requests[0] ?? "", HEADER)).toBe(0);
		expect(stateSnapshot()).toEqual(before);
	});
});
