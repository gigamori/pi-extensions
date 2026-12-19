import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

const spawnedVerbs: string[] = [];
vi.mock("node:child_process", () => ({
	spawn: (_cmd: string, args: string[]) => {
		const verb = args[3] ?? "";
		spawnedVerbs.push(verb);
		const out = verb === "resolve-root" ? "/some/root\npj\n" : verb === "toggle" ? "on\n" : "";
		return {
			stdout: {
				on: (ev: string, cb: (chunk: Buffer) => void) => {
					if (ev === "data") cb(Buffer.from(out));
				},
			},
			stderr: { on: () => {} },
			stdin: { write: () => {}, end: () => {} },
			on: (ev: string, cb: (code: number) => void) => {
				if (ev === "close") setTimeout(() => cb(0), 0);
			},
			kill: () => true,
		};
	},
}));

const { createLlmWiki } = await import("./index.js");

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

function register() {
	const handlers = new Map<string, Handler>();
	const sendMessage = vi.fn();
	const pi = {
		registerTool: vi.fn(),
		sendMessage,
		on: vi.fn((event: string, handler: Handler) => {
			handlers.set(event, handler);
		}),
	} as unknown as ExtensionAPI;
	createLlmWiki()(pi);
	return { handlers, sendMessage };
}

function ctxFor(sid: string) {
	return { cwd: "/cwd", isProjectTrusted: () => false, sessionManager: { getSessionId: () => sid } };
}

function inputWithFilingMarker(slug: string) {
	return { type: "input", text: `llm-wiki:file=${slug} what changed?`, source: "interactive" };
}

function contentOf(result: unknown): string {
	return (result as { message: { content: string } }).message.content;
}

const userRun = {
	type: "before_agent_start",
	messageType: "user",
	prompt: "what changed?",
	systemPrompt: "",
	systemPromptOptions: {},
};

const legacyRun = { type: "before_agent_start", prompt: "what changed?", systemPrompt: "", systemPromptOptions: {} };

const customRun = {
	type: "before_agent_start",
	messageType: "custom",
	message: { role: "custom", customType: "next-step", content: "continue", display: true, timestamp: 1 },
	systemPrompt: "",
	systemPromptOptions: {},
};

describe("before_agent_start for a run started by a custom message", () => {
	it("starts no llmwiki process, adds no message and leaves the filing marker for the next user run", async () => {
		const { handlers, sendMessage } = register();
		const ctx = ctxFor("sid-custom");
		await handlers.get("input")?.(inputWithFilingMarker("kept-page"), ctx);
		spawnedVerbs.length = 0;

		expect(await handlers.get("before_agent_start")?.(customRun, ctx)).toBeUndefined();
		expect(spawnedVerbs, "a custom run starts no llmwiki process").toEqual([]);
		expect(sendMessage).not.toHaveBeenCalled();

		const next = await handlers.get("before_agent_start")?.(userRun, ctx);
		expect(spawnedVerbs, "the following user run still resolves the wiki").toEqual(["resolve-root", "toggle"]);
		expect(next).toMatchObject({ message: { customType: "llm-wiki-active", display: false } });
		expect(contentOf(next)).toContain("[llm-wiki:file]");
		expect(contentOf(next)).toContain("Target page name is `kept-page`");
	});

	it.each([
		["user", userRun],
		["pi 1.1 (no messageType)", legacyRun],
	])("control: a %s run starts llmwiki, adds [wiki-active] and consumes the filing marker", async (label, run) => {
		const { handlers, sendMessage } = register();
		const ctx = ctxFor(`sid-${label}`);
		await handlers.get("input")?.(inputWithFilingMarker("once-page"), ctx);
		spawnedVerbs.length = 0;

		const first = await handlers.get("before_agent_start")?.(run, ctx);
		expect(spawnedVerbs).toEqual(["resolve-root", "toggle"]);
		expect(first).toMatchObject({ message: { customType: "llm-wiki-active", display: false } });
		expect(contentOf(first)).toContain("[wiki-active]");
		expect(contentOf(first)).toContain("Target page name is `once-page`");

		const second = await handlers.get("before_agent_start")?.(run, ctx);
		expect(contentOf(second)).toContain("[wiki-active]");
		expect(contentOf(second)).not.toContain("[llm-wiki:file]");
		expect(sendMessage).not.toHaveBeenCalled();
	});
});
