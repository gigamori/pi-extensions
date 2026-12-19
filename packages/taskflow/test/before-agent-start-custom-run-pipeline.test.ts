import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSessionFromServices,
	type ExtensionAPI,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { type CachedServices, getChildServices, terminateChildSession } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskflowExtension } from "../src/index.js";

const hooks = vi.hoisted(() => ({ scripts: [] as string[], context: "taskflow pipeline context marker" }));

vi.mock("../src/events.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/events.js")>();
	return { ...actual, EVENTS: actual.EVENTS.filter((entry) => entry.piEvent === "before_agent_start") };
});

vi.mock("../src/hook-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/hook-runner.js")>();
	return {
		...actual,
		runHook: async (scriptRel: string) => {
			hooks.scripts.push(scriptRel);
			return { kind: "json", value: { hookSpecificOutput: { additionalContext: hooks.context } } };
		},
	};
});

const TIMEOUT_MS = 30_000;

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
	root = realpathSync(mkdtempSync(join(tmpdir(), "taskflow-custom-run-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, "_projects", "_state"), { recursive: true });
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

function recorded(requests: string[]): FauxResponseStep {
	return (context) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("plain-reply");
	};
}

function taskflowEntryTypes(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message")
		.map((entry) => (entry as { customType?: string }).customType ?? "")
		.filter((customType) => customType.startsWith("taskflow"));
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

describe("taskflow before_agent_start on a run started by an idle pi.sendMessage with triggerTurn", {
	timeout: TIMEOUT_MS,
}, () => {
	it("runs no hook, adds no context and reports no project, while the user run before it does all three", async () => {
		const holder: { pi?: ExtensionAPI } = {};
		const runKinds: string[] = [];
		const projects: string[] = [];
		const capture = (pi: ExtensionAPI) => {
			holder.pi = pi;
			pi.on("before_agent_start", (event) => {
				runKinds.push(event.messageType ?? "none");
			});
		};
		const cache = new Map<string, CachedServices>();
		const services = await getChildServices(cache, {
			cwd,
			systemPrompt: "",
			extensionFactories: [
				createTaskflowExtension({
					generatedDir: join(root, "generated"),
					onProjectResolved: (project) => projects.push(project),
					log: () => {},
				}),
				capture,
			],
		});
		const faux = fauxProvider({ provider: "faux-custom-run", api: "faux-custom-run-api" });
		services.modelRuntime.registerNativeProvider(faux.provider);
		const { session } = await createAgentSessionFromServices({
			services,
			model: faux.getModel(),
			sessionManager: SessionManager.inMemory(cwd),
		});
		try {
			writeFileSync(
				join(cwd, "_projects", "_state", `${session.sessionId}.json`),
				JSON.stringify({ project: "demo" }),
			);
			const requests: string[] = [];
			faux.setResponses([recorded(requests), recorded(requests)]);

			hooks.scripts.length = 0;
			await session.prompt("go");
			expect(hooks.scripts, "the user run runs the session init hook").toEqual(["hooks/session_init.py"]);
			expect(projects, "the user run reports the project").toEqual(["demo"]);
			expect(taskflowEntryTypes(session), "the user run adds the hook context").toEqual(["taskflow-context"]);
			expect(occurrences(requests[0] ?? "", hooks.context)).toBe(1);

			hooks.scripts.length = 0;
			const send = vi.spyOn(session, "sendCustomMessage");
			holder.pi?.sendMessage({ customType: "next-step", content: "continue", display: true }, { triggerTurn: true });
			expect(send).toHaveBeenCalledTimes(1);
			await send.mock.results[0]?.value;
			await session.waitForIdle();

			expect(runKinds, "the custom run passes through before_agent_start").toEqual(["user", "custom"]);
			expect(faux.state.callCount, "the custom run reaches the model").toBe(2);
			expect(requests[1] ?? "").toContain("continue");
			expect(hooks.scripts, "the custom run runs no hook").toEqual([]);
			expect(projects, "the custom run reports no project").toEqual(["demo"]);
			expect(taskflowEntryTypes(session), "the custom run adds no taskflow entry").toEqual(["taskflow-context"]);
			expect(
				occurrences(requests[1] ?? "", hooks.context),
				"the custom run request carries only the earlier context",
			).toBe(1);
			expect(send.mock.calls.map((call) => (call[0] as { customType?: string }).customType)).toEqual(["next-step"]);
		} finally {
			await terminateChildSession(session, session.sessionId);
		}
	});
});
