import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
import { createLlmWiki } from "./index.js";

const spawned = vi.hoisted(() => ({ verbs: [] as string[] }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const { EventEmitter } = await import("node:events");
	return {
		...actual,
		spawn: (command: string, ...rest: unknown[]) => {
			if (command !== "uv") return (actual.spawn as (...args: unknown[]) => unknown)(command, ...rest);
			const verb = (rest[0] as string[])[3] ?? "";
			spawned.verbs.push(verb);
			const out = verb === "resolve-root" ? "/some/root\npj\n" : verb === "toggle" ? "on\n" : "";
			const stdout = new EventEmitter();
			const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
			proc.stdout = stdout;
			proc.stderr = new EventEmitter();
			proc.stdin = { write: () => {}, end: () => {} };
			proc.kill = () => true;
			process.nextTick(() => {
				stdout.emit("data", Buffer.from(out));
				proc.emit("close", 0);
			});
			return proc;
		},
	};
});

const TIMEOUT_MS = 30_000;
const ACTIVE_TAG = "[wiki-active]";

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
	root = realpathSync(mkdtempSync(join(tmpdir(), "llm-wiki-custom-run-")));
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

function recorded(requests: string[]): FauxResponseStep {
	return (context) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("plain-reply");
	};
}

function wikiEntryTypes(session: AgentSession): string[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message")
		.map((entry) => (entry as { customType?: string }).customType ?? "")
		.filter((customType) => customType.startsWith("llm-wiki"));
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

describe("llm-wiki before_agent_start on a run started by an idle pi.sendMessage with triggerTurn", {
	timeout: TIMEOUT_MS,
}, () => {
	it("starts no llmwiki process and adds no message, while the user run before it does both", async () => {
		const holder: { pi?: ExtensionAPI } = {};
		const runKinds: string[] = [];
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
			extensionFactories: [createLlmWiki({ agentDir }), capture],
		});
		const faux = fauxProvider({ provider: "faux-custom-run", api: "faux-custom-run-api" });
		services.modelRuntime.registerNativeProvider(faux.provider);
		const { session } = await createAgentSessionFromServices({
			services,
			model: faux.getModel(),
			sessionManager: SessionManager.inMemory(cwd),
		});
		try {
			const requests: string[] = [];
			faux.setResponses([recorded(requests), recorded(requests)]);

			spawned.verbs.length = 0;
			await session.prompt("go");
			expect(spawned.verbs, "the user run resolves the wiki").toEqual(["resolve-root", "toggle"]);
			expect(wikiEntryTypes(session), "the user run injects the wiki context").toEqual(["llm-wiki-active"]);
			expect(occurrences(requests[0] ?? "", ACTIVE_TAG)).toBe(1);

			spawned.verbs.length = 0;
			const send = vi.spyOn(session, "sendCustomMessage");
			holder.pi?.sendMessage({ customType: "next-step", content: "continue", display: true }, { triggerTurn: true });
			expect(send).toHaveBeenCalledTimes(1);
			await send.mock.results[0]?.value;
			await session.waitForIdle();

			expect(runKinds, "the custom run passes through before_agent_start").toEqual(["user", "custom"]);
			expect(faux.state.callCount, "the custom run reaches the model").toBe(2);
			expect(requests[1] ?? "").toContain("continue");
			expect(spawned.verbs, "the custom run starts no llmwiki process").toEqual([]);
			expect(wikiEntryTypes(session), "the custom run adds no llm-wiki entry").toEqual(["llm-wiki-active"]);
			expect(
				occurrences(requests[1] ?? "", ACTIVE_TAG),
				"the custom run request carries only the earlier context",
			).toBe(1);
			expect(send.mock.calls.map((call) => (call[0] as { customType?: string }).customType)).toEqual(["next-step"]);
		} finally {
			await terminateChildSession(session, session.sessionId);
		}
	});
});
