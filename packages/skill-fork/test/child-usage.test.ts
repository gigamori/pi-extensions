import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillForkExtension } from "../src/skill-fork.js";

const state = vi.hoisted(() => ({
	filePath: "",
	behavior: "complete" as "complete" | "error" | "hang",
	servicesError: false,
	replies: [] as { provider: string; model: string; input: number; output: number }[],
	sessions: [] as { finish: () => void }[],
}));

vi.mock("../src/skill-fork-registry.js", () => ({
	ForkableSkillRegistry: class {
		getByName(name: string) {
			return name === "worker" ? fixtureEntry() : undefined;
		}
		getByPath(filePath: string) {
			return filePath === state.filePath ? fixtureEntry() : undefined;
		}
	},
}));

function fixtureEntry() {
	return {
		name: "worker",
		filePath: state.filePath,
		skillDir: path.dirname(state.filePath),
		scope: "user",
		declaration: {},
	};
}

vi.mock("../src/resolve-fork-model.js", () => ({
	resolveForkModel: () => ({ model: undefined, thinkingLevel: undefined, warnings: [] }),
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<typeof import("@gigamori/pi-child-session-core")>();
	return {
		...core,
		applyToolClamp: () => [],
		syncHostProviders: async () => {},
		getChildServices: async () => {
			if (state.servicesError) throw new Error("services failed");
			return { modelRuntime: {} };
		},
		releaseChildServices: () => {},
	};
});

function usage(input: number, output: number): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
	};
}

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
	createAgentSessionFromServices: async (args: {
		sessionManager: { getSessionId: () => string; appendMessage: (message: unknown) => string };
	}) => {
		const listeners = new Set<(event: unknown) => void>();
		let finish: (() => void) | undefined;
		const session = {
			sessionId: args.sessionManager.getSessionId(),
			sessionFile: undefined,
			sessionManager: args.sessionManager,
			subscribe: (listener: (event: unknown) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			clearQueue: () => {},
			abortCompaction: () => {},
			abort: async () => {},
			finish: () => finish?.(),
			prompt: async (text: string) => {
				args.sessionManager.appendMessage({ role: "user", content: text, timestamp: 1 });
				for (const reply of state.replies) {
					const message = {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						api: "anthropic-messages",
						provider: reply.provider,
						model: reply.model,
						usage: usage(reply.input, reply.output),
						stopReason: "stop",
						timestamp: 2,
					};
					args.sessionManager.appendMessage(message);
					for (const listener of listeners) listener({ type: "message_end", message });
				}
				if (state.behavior === "hang") {
					await new Promise<void>((resolve) => {
						finish = resolve;
					});
				}
				if (state.behavior === "error") throw new Error("provider failed");
			},
		};
		state.sessions.push(session);
		return { session };
	},
}));

const ctx = {
	cwd: process.cwd(),
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => "host", getSessionFile: () => undefined },
	model: undefined,
	modelRegistry: {},
	thinkingLevel: undefined,
	signal: undefined as AbortSignal | undefined,
};

let directory: string;
let input: (event: unknown, context: unknown) => Promise<unknown>;
let toolResult: (event: unknown, context: unknown) => Promise<{ content: { text: string }[] } | undefined>;
let order: string[];
let recorded: UsageRecord[];
let appendUsage: (record: UsageRecord) => void;
let sendMessage: ReturnType<typeof vi.fn>;

function install() {
	const handlers = new Map<string, never>();
	sendMessage = vi.fn(() => {
		order.push("result");
	});
	createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false }, stopGraceSeconds: 0.02 })({
		on: (name: string, handler: never) => handlers.set(name, handler),
		sendMessage,
		appendUsage: (record: UsageRecord) => appendUsage(record),
	} as never);
	input = handlers.get("input") as unknown as typeof input;
	toolResult = handlers.get("tool_result") as unknown as typeof toolResult;
}

const readEvent = () => ({
	toolName: "read",
	input: { path: state.filePath },
	isError: false,
	content: [{ type: "text", text: "---\ncontext: fork\n---\nBody" }],
});

const twoModels = [
	{ provider: "anthropic", model: "sonnet", input: 100, output: 10 },
	{ provider: "openai", model: "gpt", input: 200, output: 20 },
	{ provider: "anthropic", model: "sonnet", input: 50, output: 5 },
];

const forkRecords = [
	{ kind: "skill-fork", provider: "anthropic", model: "sonnet", usage: usage(150, 15), note: "worker" },
	{ kind: "skill-fork", provider: "openai", model: "gpt", usage: usage(200, 20), note: "worker" },
];

beforeEach(() => {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-usage-"));
	state.filePath = path.join(directory, "SKILL.md");
	fs.writeFileSync(state.filePath, "---\ncontext: fork\n---\nBody");
	state.behavior = "complete";
	state.servicesError = false;
	state.replies = twoModels;
	state.sessions.length = 0;
	order = [];
	recorded = [];
	appendUsage = (record) => {
		recorded.push(record);
		order.push("usage");
	};
	install();
});

afterEach(async () => {
	for (const session of state.sessions) session.finish();
	await new Promise<void>((resolve) => setImmediate(resolve));
	vi.restoreAllMocks();
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("skill-fork records the fork's usage in the session that started it", () => {
	it("records each provider/model once before the /skill: result message is sent", async () => {
		await input({ text: "/skill:worker", source: "interactive" }, ctx);

		expect(recorded).toEqual(forkRecords);
		expect(order).toEqual(["usage", "usage", "result"]);
		expect(sendMessage.mock.calls[0]![0].content).toBe("ok");
	});

	it("records each provider/model once before the read's replaced tool result is returned", async () => {
		const pending = toolResult(readEvent(), ctx).then((result) => {
			order.push("result");
			return result;
		});

		const read = await pending;

		expect(recorded).toEqual(forkRecords);
		expect(order).toEqual(["usage", "usage", "result"]);
		expect(read?.content[0]!.text).toBe('<skill-fork-result name="worker">\nok\n</skill-fork-result>');
	});

	it("records what the fork consumed when it ends in an error, on both paths", async () => {
		state.behavior = "error";
		state.replies = [twoModels[0]!];

		const read = await toolResult(readEvent(), ctx);
		await input({ text: "/skill:worker", source: "interactive" }, ctx);

		expect(read?.content[0]!.text).toContain('outcome="error"');
		expect(sendMessage.mock.calls[0]![0].details.termination.outcome).toBe("error");
		const errorRecord = { kind: "skill-fork", provider: "anthropic", model: "sonnet", usage: usage(100, 10), note: "worker" };
		expect(recorded).toEqual([errorRecord, errorRecord]);
		expect(order).toEqual(["usage", "usage", "result"]);
	});

	it("records what the fork consumed when the read is cancelled while the fork runs", async () => {
		state.behavior = "hang";
		state.replies = [twoModels[1]!];
		const controller = new AbortController();

		const pending = toolResult(readEvent(), { ...ctx, signal: controller.signal });
		await vi.waitFor(() => expect(state.sessions).toHaveLength(1));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(recorded).toEqual([]);
		controller.abort();
		state.sessions[0]!.finish();
		const read = await pending;

		expect(read?.content[0]!.text).toMatch(/^<skill-fork-result name="worker" outcome="stopped" cause="cancel"/);
		expect(recorded).toEqual([
			{ kind: "skill-fork", provider: "openai", model: "gpt", usage: usage(200, 20), note: "worker" },
		]);
	});

	it("records nothing when the fork fails before its child runs", async () => {
		state.servicesError = true;

		await toolResult(readEvent(), ctx);
		await input({ text: "/skill:worker", source: "interactive" }, ctx);

		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(recorded).toEqual([]);
	});

	it("keeps both results unchanged and warns when appendUsage throws on a stale pi", async () => {
		const warnings: string[] = [];
		vi.spyOn(console, "warn").mockImplementation((message: unknown) => {
			warnings.push(String(message));
		});
		appendUsage = () => {
			throw new Error("This extension instance is stale");
		};

		const read = await toolResult(readEvent(), ctx);
		await input({ text: "/skill:worker", source: "interactive" }, ctx);

		expect(read?.content[0]!.text).toBe('<skill-fork-result name="worker">\nok\n</skill-fork-result>');
		expect(sendMessage.mock.calls[0]![0].content).toBe("ok");
		expect(sendMessage.mock.calls[0]![0].details.termination.outcome).toBe("completed");
		expect(warnings).toEqual([
			"[skill-fork] child usage not recorded for anthropic/sonnet: This extension instance is stale",
			"[skill-fork] child usage not recorded for openai/gpt: This extension instance is stale",
			"[skill-fork] child usage not recorded for anthropic/sonnet: This extension instance is stale",
			"[skill-fork] child usage not recorded for openai/gpt: This extension instance is stale",
		]);
	});
});
