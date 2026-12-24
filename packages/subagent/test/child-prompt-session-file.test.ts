import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { stream as streamAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import {
	type ExtensionContext,
	ModelRegistry,
	ModelRuntime,
	type ProviderConfig,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type CachedServices, createSubagentTool } from "../src/subagent.js";

const TASK = "summarize the notes file";
const HANDOFF = "Context paragraph one.\n\nContext paragraph two.";

function textResponse(model: string): Response {
	const events = [
		{ type: "message_start", message: { id: "offline-response", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "done" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

async function firstUserMessageOfChild(params: Record<string, unknown>): Promise<string> {
	const tmp = join(process.cwd(), "tmp");
	mkdirSync(tmp, { recursive: true });
	const root = realpathSync(mkdtempSync(join(tmp, "child-prompt-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const sessionDir = join(root, "sessions");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(
		join(agentDir, "agents", "prompt-worker.md"),
		"---\nname: prompt-worker\ndescription: Offline prompt worker\ntools: []\n---\nControlled worker.\n",
	);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External transport forbidden"));
	try {
		const client = {
			beta: {
				messages: {
					create: (payload: any) => ({ asResponse: async () => textResponse(payload.model) }),
				},
			},
		} as unknown as Anthropic;
		const provider: ProviderConfig = {
			api: "anthropic-messages",
			baseUrl: "http://localhost:0",
			apiKey: "visibly-fake-offline-key",
			models: [
				{
					id: "offline-model",
					name: "Offline model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 1000,
				},
			],
			streamSimple: (model, context, options) =>
				streamAnthropic(model as any, context, { ...options, client, cacheRetention: "none" }),
		};
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		runtime.registerProvider("prompt-offline", provider);
		await runtime.refresh({ allowNetwork: false });
		const registry = new ModelRegistry(runtime);
		const ctx = {
			cwd,
			sessionManager: SessionManager.create(cwd, sessionDir),
			isProjectTrusted: () => true,
			modelRegistry: registry,
			model: registry.find("prompt-offline", "offline-model"),
			thinkingLevel: "off",
		} as ExtensionContext;
		const tool = createSubagentTool(
			{
				contextMode: "none",
				nested: false,
				depthLimit: 2,
				childExtensions: {
					defaultAll: true,
					entries: [
						{
							id: "local:prompt-offline-provider",
							factory: (pi) => {
								pi.registerProvider("prompt-offline", provider);
							},
						},
					],
				},
			},
			0,
			new Map<string, CachedServices>(),
			{ cwd, isProjectTrusted: () => true },
		);
		const result = await tool.execute(
			"prompt-call",
			{ operation: "run", agent: "prompt-worker", task: TASK, ...params } as any,
			undefined,
			undefined,
			ctx as any,
		);
		expect(result.details!.results[0]!.exitCode).toBe(0);
		expect(fetch).not.toHaveBeenCalled();
		const childDir = join(sessionDir, "subagents");
		const files = readdirSync(childDir).filter((name) => name.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		const entries = readFileSync(join(childDir, files[0]!), "utf-8")
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line));
		const first = entries.find((entry) => entry.type === "message" && entry.message?.role === "user");
		expect(first).toBeDefined();
		return messageText(first.message.content);
	} finally {
		fetch.mockRestore();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

describe("the child's first user message in its own session file", () => {
	it("is the task behind the Task: prefix in none mode, even when handoff text is passed", async () => {
		expect(await firstUserMessageOfChild({ contextMode: "none" })).toBe(`Task: ${TASK}`);
		expect(await firstUserMessageOfChild({ contextMode: "none", handoff: HANDOFF })).toBe(`Task: ${TASK}`);
	});

	it("puts the handoff text, one blank line, then the Task: line in handoff mode", async () => {
		expect(await firstUserMessageOfChild({ contextMode: "handoff", handoff: HANDOFF })).toBe(
			`${HANDOFF}\n\nTask: ${TASK}`,
		);
	});

	it("leaves out handoff text in inherit mode", async () => {
		expect(await firstUserMessageOfChild({ contextMode: "inherit", handoff: HANDOFF })).toBe(`Task: ${TASK}`);
	});
});
