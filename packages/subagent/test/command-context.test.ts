import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	InMemoryCredentialStore,
	type Message,
	type Model,
	resolveTranscript,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/compat";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
	type ExtensionCommandContext,
	getAgentDir,
	ModelRuntime,
	type ProviderConfig,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type CachedServices, createSubagentTool } from "../src/subagent.js";
import type { SubagentDetails } from "../src/types.js";

function texts(context: TranscriptContext): string {
	return JSON.stringify(context.messages);
}

async function assertNativeRequest(context: TranscriptContext, task: string, inherit: boolean, parentUser: Message) {
	const model: Model<"anthropic-messages"> = {
		api: "anthropic-messages",
		provider: "offline-request-shape",
		id: "offline-child",
		name: "Offline child",
		baseUrl: "http://localhost:0",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 1000,
	};
	const input = JSON.stringify(context);
	const fetch = vi.fn<typeof globalThis.fetch>(async () => {
		throw new Error("Outbound transport is forbidden");
	});
	let payloadCount = 0;
	let payload: unknown;
	const output = await streamAnthropic(model, context, {
		apiKey: "visibly-fake-offline-key",
		cacheRetention: "none",
		fetch,
		onPayload: (value) => {
			payloadCount++;
			payload = value;
			throw new Error("Stopped after real request conversion before transport");
		},
	}).result();
	expect(output.stopReason).toBe("error");
	expect(output.errorMessage).toBe("Stopped after real request conversion before transport");
	expect(payloadCount).toBe(1);
	expect(fetch).not.toHaveBeenCalled();
	expect(JSON.stringify(context), "request-shape inspection must not rewrite captured input").toBe(input);
	expect(payload).toMatchObject({
		system: [{ type: "text", text: expect.stringContaining("Controlled role") }],
		tools: [{ name: "read" }],
	});
	const serialized = JSON.stringify(payload);
	for (const excluded of ["Parent authority", "Parent historical authority", "parent_only"]) {
		expect(serialized).not.toContain(excluded);
	}
	if (!payload || typeof payload !== "object" || !("messages" in payload) || !Array.isArray(payload.messages)) {
		throw new Error("Native converter must produce conversation messages");
	}
	const messages = payload.messages;
	const taskIndex = messages.findIndex((message) => JSON.stringify(message).includes(task));
	expect(taskIndex).toBeGreaterThanOrEqual(0);
	expect(messages[taskIndex]).toMatchObject({ role: "user", content: [{ type: "text", text: task }] });
	expect(messages.filter((message) => JSON.stringify(message).includes(task))).toHaveLength(1);
	if (inherit) {
		expect(messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "parent history" }, { type: "image", source: { type: "base64", media_type: "image/png" } }] });
		if (parentUser.role !== "user" || !Array.isArray(parentUser.content)) throw new Error("Image fixture required");
		const image = parentUser.content.find((block) => block.type === "image");
		expect(image).toBeDefined();
		expect(messages[0]).toMatchObject({ content: [expect.anything(), { source: { data: image?.data } }] });
		expect(messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "parent answer" }, { type: "tool_use", id: "parent-read", name: "read", input: { path: "parent.txt" } }] });
		expect(messages[2]).toMatchObject({ role: "user", content: [{ type: "tool_result", tool_use_id: "parent-read", content: "parent read result", is_error: false }] });
		expect(taskIndex, "separate child task follows inherited conversation, including later parent turns").toBeGreaterThan(2);
		for (const marker of ["parent history", "parent answer", "parent read result"]) {
			expect(messages.filter((message) => JSON.stringify(message).includes(marker))).toHaveLength(1);
		}
	} else {
		for (const marker of ["parent history", "parent answer", "parent read result"]) expect(serialized).not.toContain(marker);
	}
}

describe("common command context and registered subagent execution", () => {
	it.each([
		{ contextMode: "none", persisted: true },
		{ contextMode: "inherit", persisted: true },
		{ contextMode: "inherit", persisted: false },
	] as const)("runs $contextMode through command and registered tool with persisted=$persisted", async ({ contextMode, persisted }) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "subagent-context-")));
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(cwd);
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const refreshes: Promise<unknown>[] = [];
		const refresh = ModelRuntime.prototype.refresh;
		const refreshSpy = vi.spyOn(ModelRuntime.prototype, "refresh").mockImplementation(function (this: ModelRuntime, options) {
			const operation = refresh.call(this, options);
			refreshes.push(operation);
			return operation;
		});
		const host = fauxProvider({ provider: "context-host", models: [{ id: "faux-1", reasoning: true, input: ["text", "image"] }] });
		const captured: TranscriptContext[] = [];
		const childTrust: boolean[] = [];
		const childLoadouts: string[][] = [];
		const childSessionFiles: (string | undefined)[] = [];
		const childReads: string[] = [];
		const parentUser: Message = {
			role: "user",
			content: [
				{ type: "text", text: "parent history" },
				{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=" },
			],
			timestamp: 1,
		};
		const parentAssistant = fauxAssistantMessage([
			{ type: "text", text: "parent answer" },
			fauxToolCall("read", { path: "parent.txt" }, { id: "parent-read" }),
		], { stopReason: "toolUse", timestamp: 2 });
		const parentToolResult: Message = {
			role: "toolResult",
			toolCallId: "parent-read",
			toolName: "read",
			content: [{ type: "text", text: "parent read result" }],
			isError: false,
			timestamp: 3,
		};
		writeFileSync(join(cwd, "child.txt"), "controlled child read");
		const updates: string[] = [];
		const cache = new Map<string, CachedServices>();
		let commandResult: SubagentDetails | undefined;
		let commandContext: ExtensionCommandContext | undefined;
		let toolResult: SubagentDetails | undefined;
		let session: Awaited<ReturnType<typeof createAgentSessionFromServices>>["session"] | undefined;
		writeFileSync(
			join(agentDir, "agents", "general-purpose.md"),
			"---\nname: general-purpose\ndescription: Controlled worker\nmodel: worker\ntools: read\n---\nControlled role\n",
		);
		const child: ProviderConfig = {
			api: "controlled-context",
			baseUrl: "http://localhost:0",
			apiKey: "test-key",
			models: [
				{
					id: "worker",
					name: "Worker",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 1000,
				},
			],
			streamSimple: (model, context) => {
				captured.push(context);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const firstTurn = captured.length % 2 === 1;
					const message = {
						...fauxAssistantMessage(
							firstTurn ? fauxToolCall("read", { path: "child.txt" }) : captured.length === 2 ? "command-child" : "tool-child",
							{ stopReason: firstTurn ? "toolUse" : "stop" },
						),
						api: model.api,
						provider: model.provider,
						model: model.id,
					};
					stream.push({ type: "start", partial: { ...message, content: [] } });
					stream.push({ type: "done", reason: firstTurn ? "toolUse" : "stop", message });
				});
				return stream;
			},
		};
		host.setResponses([
			fauxAssistantMessage(
				fauxToolCall("subagent", { operation: "run", agent: "general-purpose", task: "tool task", contextMode }),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("host-done"),
		]);
		try {
			expect(realpathSync(getAgentDir())).toBe(realpathSync(agentDir));
			const runtime = await ModelRuntime.create({
				credentials: new InMemoryCredentialStore(),
				modelsPath: null,
				refreshOnCreate: false,
			});
			runtime.registerNativeProvider(host.provider);
			runtime.registerProvider("context-child", child);
			const tool = createSubagentTool(
				{
					contextMode: "none",
					nested: false,
					depthLimit: 2,
					childExtensions: {
						defaultAll: true,
						entries: [
							{
								id: "local:controlled-child",
								factory: (pi) => {
									pi.registerProvider("context-child", child);
									pi.on("before_agent_start", (_event, ctx) => {
										childTrust.push(ctx.isProjectTrusted());
										childLoadouts.push(pi.getActiveTools());
										childSessionFiles.push(ctx.sessionManager.getSessionFile());
									});
									pi.on("tool_result", (event) => {
										if (event.toolName === "read") childReads.push(JSON.stringify(event.content));
									});
								},
							},
						],
					},
				},
				0,
				cache,
				{ cwd, isProjectTrusted: () => true },
			);
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: runtime,
				settingsManager: SettingsManager.inMemory(
					{ compaction: { enabled: false }, retry: { enabled: false } },
					{ projectTrusted: true },
				),
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
					appendSystemPrompt: ["Parent authority"],
					extensionFactories: [
						(pi) => {
							pi.registerTool(tool);
							pi.registerCommand("context-child", {
								description: "Controlled child",
								handler: async (_args, ctx) => {
									commandContext = ctx;
									const result = await tool.execute(
										"command",
										{ operation: "run", agent: "general-purpose", task: "command task", contextMode },
										undefined,
										(partial) => {
											updates.push(JSON.stringify(partial.content));
										},
										ctx,
									);
									commandResult = result.details;
								},
							});
							pi.on("tool_result", (event) => {
								if (event.toolName === "subagent") toolResult = event.details as SubagentDetails;
							});
						},
					],
				},
			});
			const manager = persisted ? SessionManager.create(cwd, join(root, "sessions")) : SessionManager.inMemory(cwd);
			manager.appendMessage({
				role: "system",
				content: "Parent historical authority",
				toolsAdded: [{ name: "parent_only", description: "Parent-only capability", parameters: { type: "object", properties: {} } }],
				timestamp: 0,
			});
			manager.appendMessage(parentUser);
			manager.appendMessage(parentAssistant);
			manager.appendMessage(parentToolResult);
			session = (
				await createAgentSessionFromServices({
					services,
					model: host.getModel(),
					thinkingLevel: "low",
					sessionManager: manager,
				})
			).session;
			await session.prompt("/context-child");
			expect(commandContext).toBeDefined();
			expect("tools" in commandContext!).toBe(false);
			expect("executeTool" in commandContext!).toBe(false);
			expect(commandResult?.termination?.outcome).toBe("completed");
			expect(updates.some((text) => text.includes("command-child"))).toBe(true);
			await session.prompt("run registered tool");
			expect(toolResult?.termination?.outcome).toBe("completed");
			expect(captured).toHaveLength(4);
			expect(childTrust).toEqual([true, true]);
			expect(childLoadouts).toEqual([["read"], ["read"]]);
			expect(childReads).toHaveLength(2);
			for (const output of childReads) expect(output).toContain("controlled child read");
			for (const [index, context] of captured.entries()) {
				expect(getCurrentTools(context.messages).map((entry) => entry.name)).toEqual(["read"]);
				expect(getCurrentSystemPrompt(context.messages)).toContain("Controlled role");
				expect(getCurrentSystemPrompt(context.messages)).not.toContain("Parent authority");
				expect(getCurrentSystemPrompt(context.messages)).not.toContain("Parent historical authority");
				const task = index < 2 ? "Task: command task" : "Task: tool task";
				const taskIndex = context.messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes(task));
				expect(taskIndex).toBeGreaterThan(0);
				expect(context.messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(task))).toHaveLength(1);
				if (contextMode === "inherit") {
					const userIndex = context.messages.findIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("parent history"));
					expect(userIndex, "actual child request receives parent conversation").toBeGreaterThanOrEqual(0);
					const projected = resolveTranscript(context, undefined);
					expect(projected.messages[0]?.role, "public default-collapse projection carries effective authority, not raw metadata order").toBe("system");
					expect(getCurrentSystemPrompt(projected.messages)).toContain("Controlled role");
					expect(getCurrentTools(projected.messages).map((entry) => entry.name)).toEqual(["read"]);
					expect(projected.messages.slice(1)).toEqual(context.messages.filter((message) => message.role !== "system"));
					const assistantIndex = context.messages.findIndex((message) => message.role === "assistant" && JSON.stringify(message.content).includes("parent answer"));
					const resultIndex = context.messages.findIndex((message) => message.role === "toolResult" && message.toolCallId === "parent-read");
					expect(assistantIndex).toBeGreaterThan(userIndex);
					expect(resultIndex).toBeGreaterThan(assistantIndex);
					expect(taskIndex).toBeGreaterThan(resultIndex);
					for (const original of [parentUser, parentAssistant, parentToolResult]) {
						expect(context.messages.filter((message) => JSON.stringify(message) === JSON.stringify(original))).toHaveLength(1);
					}
				} else {
					expect(texts(context)).not.toContain("parent history");
					expect(texts(context)).not.toContain("parent answer");
					expect(texts(context)).not.toContain("parent read result");
				}
				await assertNativeRequest(context, task, contextMode === "inherit", parentUser);
			}
			for (const [index, details] of [commandResult, toolResult].entries()) {
				expect(details?.results[0]).toMatchObject({
					model: "worker",
					modelProvider: "context-child",
					thinkingLevel: "low",
					exitCode: 0,
				});
				const lineage = details?.results[0]?.sessionLineage;
				if (!persisted) {
					expect(lineage).toBeUndefined();
					expect(childSessionFiles[index]).toBeUndefined();
					continue;
				}
				expect(lineage?.childSessionPath).toBe(childSessionFiles[index]);
				expect(lineage?.childSessionId).not.toBe(manager.getSessionId());
				const childManager = SessionManager.open(lineage!.childSessionPath!);
				expect(childManager.getHeader()?.parentSession).toBe(manager.getSessionFile());
				const lineageEntry = childManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === "session-lineage");
				expect(lineageEntry).toMatchObject({ data: { kind: "subagent", parentSessionId: manager.getSessionId(), parentSessionPath: manager.getSessionFile(), goal: index === 0 ? "command task" : "tool task" } });
				const saved = readFileSync(lineage!.childSessionPath!, "utf8");
				expect(saved).toContain("session-lineage");
				expect(saved).toContain("child-run-termination");
				if (contextMode === "inherit") expect(saved).toContain("parent history");
				else expect(saved).not.toContain("parent history");
			}
		} finally {
			if (session) {
				await session.abort();
				session.dispose();
			}
			for (const services of cache.values()) {
				services.resourceLoader.getExtensions().runtime.invalidate();
				await services.settingsManager.flush();
			}
			let settled = 0;
			while (settled < refreshes.length) {
				const batch = refreshes.slice(settled);
				settled = refreshes.length;
				await Promise.allSettled(batch);
			}
			refreshSpy.mockRestore();
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	}, 30000);
});
