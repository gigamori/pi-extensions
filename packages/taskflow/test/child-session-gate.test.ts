import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import { type CachedServices, getChildServices, terminateChildSession } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTaskflowExtension } from "../src/index.js";

const HAS_UV = spawnSync("uv", ["--version"], { shell: false }).status === 0;
const TIMEOUT_MS = 60_000;
const GATE_REASON_FRAGMENT = "Grep over project-notes/ without `::`";

let root: string;
let cwd: string;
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
	root = realpathSync(mkdtempSync(join(tmpdir(), "taskflow-child-gate-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	const specs = join(cwd, "_projects", "demo", "project-notes", "specs");
	mkdirSync(specs, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(specs, "a.md"), "widget\n");
	writeFileSync(join(specs, "b.md"), "widget\n");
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

describe.skipIf(!HAS_UV)("child-ledger notes scan gate in a real child session", { timeout: TIMEOUT_MS }, () => {
	it("denies the child's corpus-scan grep with the gate's reason, with no lineage entry", async () => {
		const cache = new Map<string, CachedServices>();
		const services = await getChildServices(cache, {
			cwd,
			systemPrompt: "",
			extensionFactories: [createTaskflowExtension({ mode: "child-ledger", log: () => {} })],
			lease: true,
		});
		const faux = fauxProvider({ provider: "faux-gate", api: "faux-gate-api" });
		services.modelRuntime.registerNativeProvider(faux.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSessionFromServices({
			services,
			model: faux.getModel(),
			sessionManager,
			tools: ["read", "grep"],
		});
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("grep", { path: "_projects/demo/project-notes", pattern: "widget" }, { id: "call-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("done"),
		]);
		try {
			await session.prompt("search the notes");
			const toolResult = session.messages.find(
				(message) =>
					(message as { role?: string }).role === "toolResult" &&
					(message as { toolCallId?: string }).toolCallId === "call-1",
			) as { isError?: boolean; content?: { type: string; text?: string }[] } | undefined;
			expect(toolResult).toBeDefined();
			expect(toolResult?.isError).toBe(true);
			const text = (toolResult?.content ?? []).map((block) => block.text ?? "").join("");
			expect(text).toContain(GATE_REASON_FRAGMENT);
		} finally {
			await terminateChildSession(session, session.sessionId);
		}
	});
});
