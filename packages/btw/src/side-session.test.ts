import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { createAgentSessionServices, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_MODEL_CALLS, READ_ONLY_TOOLS, runSideSession } from "./side-session.js";

const TIMEOUT_MS = 30_000;

let root: string;
let cwd: string;
let agentDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "btw-side-")));
	cwd = join(root, "work");
	agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(cwd, "note.txt"), "FILE_CONTENT");
	writeFileSync(join(agentDir, "settings.json"), '{"compaction":{"enabled":true}}');
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	for (let attempt = 0; attempt < 10 && existsSync(root); attempt++) {
		rmSync(root, { recursive: true, force: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
});

const MAIN_TOOLS = ["read", "bash", "edit", "write", "subagent"].map((name) => ({
	name,
	description: name,
	parameters: { type: "object", properties: {} },
}));

function makeParent() {
	const sm = SessionManager.inMemory(cwd);
	sm.appendMessage({ role: "system", content: "MAIN_PROMPT", toolsAdded: MAIN_TOOLS, timestamp: 1 } as any);
	sm.appendMessage({ role: "user", content: [{ type: "text", text: "PARENT_QUESTION" }], timestamp: 2 });
	sm.appendMessage(fauxAssistantMessage("PARENT_ANSWER"));
	return sm;
}

async function makeCtx(faux: ReturnType<typeof fauxProvider>, parent: SessionManager) {
	const host = await createAgentSessionServices({
		cwd,
		resourceLoaderOptions: { noExtensions: true, noSkills: true },
	});
	host.modelRuntime.registerNativeProvider(faux.provider);
	return {
		cwd,
		model: faux.getModel(),
		thinkingLevel: "off",
		sessionManager: parent,
		modelRegistry: new ModelRegistry(host.modelRuntime),
		isProjectTrusted: () => false,
	} as any;
}

function makeDeps() {
	return { servicesCache: new Map() };
}

function events() {
	const log: string[] = [];
	return {
		log,
		handlers: {
			onAssistantStart: () => log.push("assistant"),
			onTextDelta: () => {},
			onToolStart: (name: string) => log.push(`tool:${name}`),
		},
	};
}

function captured(seen: { tools: string[]; prompt: string; sessionId?: string }[], reply: any): FauxResponseStep {
	return (context, options) => {
		seen.push({
			tools: getCurrentTools(context.messages).map((tool) => tool.name),
			prompt: getCurrentSystemPrompt(context.messages),
			sessionId: options?.sessionId,
		});
		return reply;
	};
}

describe("the in-memory copy of the parent branch", () => {
	it("holds the copied branch in getEntries(), so the entry count before the prompt covers it", () => {
		const branch = makeParent().getBranch();

		const child = SessionManager.inMemory(cwd, undefined, branch);

		expect(branch.length).toBeGreaterThan(0);
		expect(child.getEntries().map((entry) => entry.id)).toEqual(branch.map((entry) => entry.id));
	});
});

describe("runSideSession", () => {
	it(
		"runs the tool loop with only the read-only tools and returns the final answer",
		async () => {
			const faux = fauxProvider({ provider: "faux-a", api: "faux-a-api" });
			const seen: { tools: string[]; prompt: string; sessionId?: string }[] = [];
			faux.setResponses([
				captured(
					seen,
					fauxAssistantMessage([fauxText("LOOKING"), fauxToolCall("read", { path: "note.txt" })], {
						stopReason: "toolUse",
					}),
				),
				captured(seen, fauxAssistantMessage("FINAL_ANSWER")),
			]);
			const parent = makeParent();
			const before = parent.getEntries().length;
			const { log, handlers } = events();

			const result = await runSideSession(
				await makeCtx(faux, parent),
				{ question: "SIDE_QUESTION" },
				makeDeps(),
				new AbortController().signal,
				handlers,
			);

			expect(result.ending).toBe("answered");
			expect(result.answer, "the preamble before a tool call is not part of the answer").toBe("FINAL_ANSWER");
			expect(seen[0].tools.sort(), "the tools of the main session must not reach the provider").toEqual(
				[...READ_ONLY_TOOLS].sort(),
			);
			expect(log).toEqual(["assistant", "tool:read", "assistant"]);
			expect(result.messages.map((message) => message.role)).toEqual(["assistant", "toolResult", "assistant"]);
			expect(JSON.stringify(result.messages[1]), "the read tool really ran").toContain("FILE_CONTENT");
			expect(parent.getEntries().length, "the parent session gets no entry").toBe(before);
			expect(existsSync(join(agentDir, "sessions")), "the child leaves no session file").toBe(false);
		},
		TIMEOUT_MS,
	);

	it(
		"returns what the child consumed per provider/model, without the copied parent branch",
		async () => {
			const faux = fauxProvider({ provider: "faux-k", api: "faux-k-api" });
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("read", { path: "note.txt" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("FINAL_ANSWER"),
			]);
			const parent = makeParent();
			const parentUsage = {
				input: 1000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			parent.appendMessage({
				...fauxAssistantMessage("PARENT_PAID"),
				provider: "parent-provider",
				model: "parent-model",
				usage: parentUsage,
			});
			parent.appendUsage("subagent", "parent-provider", "parent-model", parentUsage);
			const before = parent.getEntries().length;

			const result = await runSideSession(
				await makeCtx(faux, parent),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			const assistants = result.messages.filter((message) => message.role === "assistant");
			expect(assistants).toHaveLength(2);
			const sum = (field: "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens") =>
				assistants.reduce((total, message) => total + message.usage[field], 0);
			expect(sum("totalTokens"), "the faux provider reports tokens").toBeGreaterThan(0);
			expect(result.usage.map((record) => `${record.provider}/${record.model}`)).toEqual([
				`faux-k/${faux.getModel().id}`,
			]);
			expect(result.usage[0].usage).toMatchObject({
				input: sum("input"),
				output: sum("output"),
				cacheRead: sum("cacheRead"),
				cacheWrite: sum("cacheWrite"),
				totalTokens: sum("totalTokens"),
			});
			expect(parent.getEntries().length, "the parent session still gets no entry").toBe(before);
		},
		TIMEOUT_MS,
	);

	it(
		"returns no usage when the child never ran",
		async () => {
			const faux = fauxProvider({ provider: "faux-l", api: "faux-l-api" });

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				{
					...makeDeps(),
					childExtensions: async () => {
						throw new Error("NO_EXTENSIONS");
					},
				},
				new AbortController().signal,
				events().handlers,
			);

			expect(result.ending).toBe("error");
			expect(result.errorMessage).toBe("NO_EXTENSIONS");
			expect(result.usage).toEqual([]);
			expect(faux.state.callCount).toBe(0);
		},
		TIMEOUT_MS,
	);

	it(
		"does not execute a tool outside the allowlist",
		async () => {
			const faux = fauxProvider({ provider: "faux-b", api: "faux-b-api" });
			const marker = join(cwd, "written-by-bash");
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: `echo x > "${marker}"` }), { stopReason: "toolUse" }),
				fauxAssistantMessage("FINAL_ANSWER"),
			]);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(existsSync(marker), "bash must not run in a side session").toBe(false);
			expect(result.messages[1]).toMatchObject({ role: "toolResult", isError: true });
			expect(result.ending).toBe("answered");
		},
		TIMEOUT_MS,
	);

	it(
		"does not compact in the child and leaves the user's settings file untouched",
		async () => {
			const faux = fauxProvider({
				provider: "faux-c",
				api: "faux-c-api",
				models: [{ id: "tiny", contextWindow: 2000, maxTokens: 100 }],
			});
			faux.setResponses([fauxAssistantMessage("FIRST_RESPONSE"), fauxAssistantMessage("SECOND_RESPONSE")]);
			const settingsBefore = readFileSync(join(agentDir, "settings.json"), "utf8");
			const parent = makeParent();
			for (let round = 0; round < 8; round++) {
				parent.appendMessage({ role: "user", content: [{ type: "text", text: "x".repeat(40_000) }], timestamp: 3 });
				parent.appendMessage(fauxAssistantMessage("y".repeat(40_000)));
			}

			const result = await runSideSession(
				await makeCtx(faux, parent),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(faux.state.callCount, "a compaction would add a summary request").toBe(1);
			expect(result.answer, "the first model request answers the question").toBe("FIRST_RESPONSE");
			expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(settingsBefore);
		},
		TIMEOUT_MS,
	);

	it(
		"delivers a mode injection as system prompt and keeps it out of the returned messages",
		async () => {
			const faux = fauxProvider({ provider: "faux-d", api: "faux-d-api" });
			const seen: { tools: string[]; prompt: string; sessionId?: string }[] = [];
			faux.setResponses([captured(seen, fauxAssistantMessage("FINAL_ANSWER"))]);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q", injection: "MODE_BODY" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(seen[0].prompt).toContain("MODE_BODY");
			expect(JSON.stringify(result.messages)).not.toContain("MODE_BODY");
		},
		TIMEOUT_MS,
	);

	it(
		"keeps a mode injection in the system prompt of every model call when a guard edits the prompt",
		async () => {
			const faux = fauxProvider({ provider: "faux-j", api: "faux-j-api" });
			const seen: { tools: string[]; prompt: string; sessionId?: string }[] = [];
			faux.setResponses([
				captured(seen, fauxAssistantMessage(fauxToolCall("read", { path: "note.txt" }), { stopReason: "toolUse" })),
				captured(seen, fauxAssistantMessage("FINAL_ANSWER")),
			]);
			const guard = (pi: any) => {
				pi.on("before_agent_start", (event: { systemPrompt: string }) => ({
					systemPrompt: `${event.systemPrompt}\n\nGUARD_SECTION`,
				}));
			};
			const parent = makeParent();
			const before = parent.getEntries().length;

			const result = await runSideSession(
				await makeCtx(faux, parent),
				{ question: "q", injection: "MODE_BODY" },
				{
					...makeDeps(),
					childExtensions: async () => ({
						entries: [{ id: "guard", mandatory: true, factory: guard }],
						defaultAll: true,
					}),
				},
				new AbortController().signal,
				events().handlers,
			);

			expect(result.ending).toBe("answered");
			expect(seen[0].prompt, "the guard must have run").toContain("GUARD_SECTION");
			expect(seen[0].prompt, "a guard's prompt must not drop the mode").toContain("MODE_BODY");
			expect(seen[1].prompt, "the mode holds for the whole run").toContain("MODE_BODY");
			expect(parent.getEntries().length).toBe(before);
		},
		TIMEOUT_MS,
	);

	it(
		"uses a session id of its own",
		async () => {
			const faux = fauxProvider({ provider: "faux-e", api: "faux-e-api" });
			const seen: { tools: string[]; prompt: string; sessionId?: string }[] = [];
			faux.setResponses([captured(seen, fauxAssistantMessage("FINAL_ANSWER"))]);
			const parent = makeParent();

			await runSideSession(
				await makeCtx(faux, parent),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(seen[0].sessionId, "the provider must see the child session").toBeTruthy();
			expect(seen[0].sessionId, "the side session must not share the main session's id").not.toBe(
				parent.getSessionId(),
			);
		},
		TIMEOUT_MS,
	);

	it(
		"stops at the model call limit",
		async () => {
			const faux = fauxProvider({ provider: "faux-f", api: "faux-f-api" });
			faux.setResponses(
				Array.from({ length: MAX_MODEL_CALLS + 5 }, () =>
					fauxAssistantMessage(fauxToolCall("read", { path: "note.txt" }), { stopReason: "toolUse" }),
				),
			);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(result.ending).toBe("limit");
			expect(faux.state.callCount).toBe(MAX_MODEL_CALLS);
		},
		TIMEOUT_MS,
	);

	it(
		"reports an answer the provider ended as aborted, so it is not forkable",
		async () => {
			const faux = fauxProvider({ provider: "faux-g", api: "faux-g-api" });
			faux.setResponses([fauxAssistantMessage("PARTIAL", { stopReason: "aborted" })]);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(result.ending).toBe("aborted");
		},
		TIMEOUT_MS,
	);

	it(
		"reports an empty final response as no answer",
		async () => {
			const faux = fauxProvider({ provider: "faux-h", api: "faux-h-api" });
			faux.setResponses([fauxAssistantMessage([])]);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				makeDeps(),
				new AbortController().signal,
				events().handlers,
			);

			expect(result.ending).toBe("no-answer");
		},
		TIMEOUT_MS,
	);

	it(
		"ends as aborted when the signal fires",
		async () => {
			const faux = fauxProvider({ provider: "faux-i", api: "faux-i-api" });
			const abort = new AbortController();
			faux.setResponses([
				(async () => {
					abort.abort();
					await new Promise((resolve) => setTimeout(resolve, 50));
					return fauxAssistantMessage("LATE");
				}) as FauxResponseStep,
			]);

			const result = await runSideSession(
				await makeCtx(faux, makeParent()),
				{ question: "q" },
				makeDeps(),
				abort.signal,
				events().handlers,
			);

			expect(result.ending).toBe("aborted");
		},
		TIMEOUT_MS,
	);
});
