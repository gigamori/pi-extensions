import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, PI_ATTRIBUTION, type TranscriptContext } from "@earendil-works/pi-ai";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerHandlers } from "../src/handlers.js";
import { resolvePaths } from "../src/paths.js";
import { readProjectFromState } from "../src/project-notify.js";

const HAS_UV = spawnSync("uv", ["--version"], { shell: false }).status === 0;
const VENDOR_ROOT = resolvePaths().vendorRoot;

let root: string;
let sessionCounter = 0;

function freshSessionId(): string {
	sessionCounter += 1;
	return `dddddddd-dddd-7ddd-8ddd-${String(sessionCounter).padStart(12, "0")}`;
}

function fakePi(settings: Record<string, unknown> = {}) {
	const handlers = new Map<string, (event: any, ctx: any) => any>();
	const sent: [any, any][] = [];
	return {
		pi: {
			on: (event: string, handler: any) => handlers.set(event, handler),
			sendMessage: (message: any, options: any) => sent.push([message, options]),
			getSettings: () => settings,
		} as any,
		handlers,
		sent,
	};
}

function fakeCtx(sessionId: string, cwd: string) {
	return {
		cwd,
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
		signal: undefined,
	} as any;
}

function register(pi: any, env?: Record<string, string>) {
	registerHandlers(pi, { vendorRoot: VENDOR_ROOT, env, mode: "full", onProjectResolved: undefined, log: () => {} });
}

function registerChildLedger(pi: any, log: (level: string, message: string) => void = () => {}) {
	registerHandlers(pi, { vendorRoot: VENDOR_ROOT, env: undefined, mode: "child-ledger", onProjectResolved: undefined, log });
}

function inMemoryChildCtx(sessionId: string) {
	return {
		...fakeCtx(sessionId, root),
		sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined, getEntries: () => [] },
	};
}

const STALE_STATE_IDS = [
	"22222222-2222-7222-8222-222222222201",
	"22222222-2222-7222-8222-222222222202",
	"22222222-2222-7222-8222-222222222203",
];
const STALE_AGE_MS = 10 * 86400 * 1000;
const USER_MESSAGE = { role: "user", content: [{ type: "text", text: "go" }] };

function stateDir(): string {
	return join(root, "_projects", "_state");
}

function ledgerLines(sessionId: string, extension: string): string[] {
	const ledger = join(stateDir(), `${sessionId}.${extension}`);
	if (!existsSync(ledger)) {
		return [];
	}
	return readFileSync(ledger, "utf-8")
		.split(/\r?\n/)
		.filter((line) => line !== "");
}

function writeResult(path: string) {
	return {
		type: "tool_result",
		toolCallId: "t1",
		toolName: "write",
		input: { path, content: "hello" },
		content: [],
		isError: false,
	};
}

function readResult(path: string) {
	return { type: "tool_result", toolCallId: "t1", toolName: "read", input: { path }, content: [], isError: false };
}

function assistantMessage(stopReason: string) {
	return { role: "assistant", content: [{ type: "text", text: "done" }], stopReason };
}

function seedStaleStateFiles(): void {
	const past = new Date(Date.now() - STALE_AGE_MS);
	for (const id of STALE_STATE_IDS) {
		const file = join(stateDir(), `${id}.json`);
		writeFileSync(file, JSON.stringify({ project: "" }), "utf-8");
		utimesSync(file, past, past);
	}
}

function remainingStaleStateFiles(): number {
	return STALE_STATE_IDS.filter((id) => existsSync(join(stateDir(), `${id}.json`))).length;
}

function expandSkillCommand(text: string): string {
	if (!text.startsWith("/skill:")) {
		return text;
	}
	const spaceIndex = text.indexOf(" ");
	const name = spaceIndex === -1 ? text.slice("/skill:".length) : text.slice("/skill:".length, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();
	const source = readFileSync(join(VENDOR_ROOT, "skills", name, "SKILL.md"), "utf-8");
	const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
	const block = `<skill name="${name}" location="/path/to/${name}/SKILL.md">\nReferences are relative to /path/to/${name}.\n\n${body}\n</skill>`;
	return args ? `${block}\n\n${args}` : block;
}

function stateProject(sessionId: string): string | undefined {
	const file = join(stateDir(), `${sessionId}.json`);
	if (!existsSync(file)) {
		return undefined;
	}
	return JSON.parse(readFileSync(file, "utf-8")).project;
}

function emptyClaudeConfigDir(): string {
	const dir = join(root, "claude-config");
	mkdirSync(dir, { recursive: true });
	return dir;
}

function abortedSignal(): AbortSignal {
	const controller = new AbortController();
	controller.abort();
	return controller.signal;
}

const TEST_MODEL = {
	id: "summary-model",
	name: "summary-model",
	api: "taskflow-test-api",
	provider: "taskflow-test-provider",
	baseUrl: "https://model.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100000,
	maxTokens: 4096,
};
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const RESOLVED_AUTH = {
	ok: true,
	apiKey: "test-key",
	headers: { "x-test": "1", "x-removed": null },
	baseUrl: "https://override.invalid",
	env: { TEST_ENV: "1" },
};
const SUMMARY_TEXT = "summary from the provider";
const MANUAL_INSTRUCTIONS = "keep the API decisions";

interface ProviderCall {
	self: unknown;
	model: { baseUrl?: string };
	context: TranscriptContext;
	options: {
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		sessionId?: string;
		identity?: unknown;
	};
}

function seedPendingProgress(sid: string): void {
	writeFileSync(join(stateDir(), `${sid}.json`), JSON.stringify({ project: "demo-project" }), "utf-8");
	const taskDir = join(root, "_projects", "demo-project", "tasks", "1_in_progress");
	mkdirSync(taskDir, { recursive: true });
	writeFileSync(join(taskDir, "demo-task.md"), "# Demo task\n\nSome unlogged work.\n", "utf-8");
	writeFileSync(
		join(stateDir(), `${sid}.touched`),
		"_projects/demo-project/tasks/1_in_progress/demo-task.md\n",
		"utf-8",
	);
}

function compactionPreparation() {
	return {
		firstKeptEntryId: "entry-kept",
		messagesToSummarize: [
			{ role: "user", content: [{ type: "text", text: "please work on the demo task" }], timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "working on it" }],
				api: TEST_MODEL.api,
				provider: TEST_MODEL.provider,
				model: TEST_MODEL.id,
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: 2,
			},
		],
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 1000,
		previousSummary: undefined,
		fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
		settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
	};
}

function recordingProvider() {
	const calls: ProviderCall[] = [];
	const provider = {
		streamSimple(
			this: unknown,
			model: ProviderCall["model"],
			context: ProviderCall["context"],
			options: ProviderCall["options"],
		) {
			calls.push({ self: this, model, context, options });
			return {
				result: async () => ({
					role: "assistant",
					content: [{ type: "text", text: SUMMARY_TEXT }],
					api: TEST_MODEL.api,
					provider: TEST_MODEL.provider,
					model: TEST_MODEL.id,
					usage: ZERO_USAGE,
					stopReason: "stop",
					timestamp: 3,
				}),
			};
		},
	};
	return { provider, calls };
}

function summaryPrompt(call: ProviderCall): string {
	return call.context.messages.map((message) => contentText(message.content, "")).join("");
}

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-hooks-it-")));
	mkdirSync(join(root, "_projects", "_state"), { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!HAS_UV)("registered handlers against the real vendored hooks", () => {
	it("denies a Grep over project-notes/ that has no :: anchor (notes_scan_gate.py)", async () => {
		const { pi, handlers } = fakePi();
		register(pi);
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "project-notes/foo.md", pattern: "widget" },
		};
		const result = await handlers.get("tool_call")?.(event, fakeCtx(freshSessionId(), root));
		expect(result?.block).toBe(true);
		expect(typeof result?.reason).toBe("string");
		expect(result?.reason.length).toBeGreaterThan(0);
	});

	it("allows a :: symbol Grep over project-notes/ through", async () => {
		const { pi, handlers } = fakePi();
		register(pi);
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "project-notes/foo.md", pattern: "foo.md::widget" },
		};
		const result = await handlers.get("tool_call")?.(event, fakeCtx(freshSessionId(), root));
		expect(result).toBeUndefined();
	});

	it("allows a Grep confined to one existing note", async () => {
		const specs = join(root, "_projects", "gate-project", "project-notes", "specs");
		mkdirSync(specs, { recursive: true });
		writeFileSync(join(specs, "one.md"), "anchors: []\n", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi);
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "_projects/gate-project/project-notes/specs/one.md", pattern: "^anchors:" },
		};
		const result = await handlers.get("tool_call")?.(event, fakeCtx(freshSessionId(), root));
		expect(result).toBeUndefined();
	});

	it("allows a Grep of one existing note named with an ideographic space for its ASCII space", async () => {
		const specs = join(root, "_projects", "gate-project", "project-notes", "specs");
		mkdirSync(specs, { recursive: true });
		writeFileSync(join(specs, "two notes.md"), "anchors: []\n", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi);
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "_projects/gate-project/project-notes/specs/two\u3000notes.md", pattern: "^anchors:" },
		};
		const result = await handlers.get("tool_call")?.(event, fakeCtx(freshSessionId(), root));
		expect(result).toBeUndefined();
	});

	it("appends the written path to .touched (touched_capture.py)", async () => {
		const sid = freshSessionId();
		writeFileSync(join(root, "_projects", "_state", `${sid}.json`), "{}", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi);
		const event = {
			type: "tool_result",
			toolCallId: "t1",
			toolName: "write",
			input: { path: "project-notes/specs/demo.md", content: "hello" },
			content: [],
			isError: false,
		};
		await handlers.get("tool_result")?.(event, fakeCtx(sid, root));
		const touched = readFileSync(join(root, "_projects", "_state", `${sid}.touched`), "utf-8");
		expect(touched).toContain("project-notes/specs/demo.md");
	});

	it("returns a taskflow-context message and persists state for a pj: engagement (session_init.py)", async () => {
		const sid = freshSessionId();
		const { pi, handlers } = fakePi();
		register(pi);
		const event = { type: "before_agent_start", messageType: "user", prompt: "pj:demo-project please help", systemPrompt: "", systemPromptOptions: {} };
		const result = await handlers.get("before_agent_start")?.(event, fakeCtx(sid, root));
		expect(result?.message?.customType).toBe("taskflow-context");
		expect(typeof result?.message?.content).toBe("string");
		expect((result?.message?.content as string).length).toBeGreaterThan(100);
		expect(existsSync(join(root, "_projects", "_state", `${sid}.json`))).toBe(true);
	});

	it("gives a typed pj: /progress input the skill body and the project header on the same turn (session_init.py)", async () => {
		const sid = freshSessionId();
		const { pi, handlers } = fakePi();
		register(pi);
		const ctx = fakeCtx(sid, root);
		const typed = "pj:demo-project /progress check";
		const inputResult = await handlers.get("input")?.({ type: "input", text: typed, source: "interactive" }, ctx);
		const prompt = expandSkillCommand(inputResult?.action === "transform" ? inputResult.text : typed);
		expect(prompt.startsWith('<skill name="progress"')).toBe(true);
		expect(prompt).not.toContain("pj:demo-project");
		const event = { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
		const result = await handlers.get("before_agent_start")?.(event, ctx);
		const content = String(result?.message?.content ?? "");
		expect(content).toContain("[Progress Session]");
		expect(content).toContain("current_project=demo-project");
		expect(stateProject(sid)).toBe("demo-project");
		expect(event.prompt).toBe(prompt);
	});

	it.each(["/progress check pj:demo-project", "/skill:progress check pj:demo-project"])(
		"gives a typed %s input the skill body and the project header on the same turn (session_init.py)",
		async (typed) => {
			const sid = freshSessionId();
			const { pi, handlers } = fakePi();
			register(pi);
			const ctx = fakeCtx(sid, root);
			const inputResult = await handlers.get("input")?.({ type: "input", text: typed, source: "interactive" }, ctx);
			expect(inputResult?.action).toBe("transform");
			const prompt = expandSkillCommand(inputResult?.action === "transform" ? inputResult.text : typed);
			expect(prompt.startsWith('<skill name="progress"')).toBe(true);
			expect(prompt).not.toContain("pj:demo-project");
			const event = { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
			const result = await handlers.get("before_agent_start")?.(event, ctx);
			const content = String(result?.message?.content ?? "");
			expect(content).toContain("[Progress Session]");
			expect(content).toContain("current_project=demo-project");
			expect(stateProject(sid)).toBe("demo-project");
			expect(event.prompt).toBe(prompt);
		},
	);

	it("reads the project from a pj: inside a fence in typed /progress arguments, as session_init.py does (session_init.py)", async () => {
		const sid = freshSessionId();
		const { pi, handlers } = fakePi();
		register(pi);
		const ctx = fakeCtx(sid, root);
		const typed = "/progress check\n```\npj:demo-project\n```";
		const inputResult = await handlers.get("input")?.({ type: "input", text: typed, source: "interactive" }, ctx);
		expect(inputResult).toEqual({ action: "transform", text: "/skill:progress check\n```\n\n```" });
		const prompt = expandSkillCommand(inputResult.text);
		const event = { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
		const result = await handlers.get("before_agent_start")?.(event, ctx);
		expect(String(result?.message?.content ?? "")).toContain("current_project=demo-project");
		expect(stateProject(sid)).toBe("demo-project");
	});

	it("reads no project from a pj: that sits behind the expanded skill body (session_init.py)", async () => {
		const sid = freshSessionId();
		const { pi, handlers } = fakePi();
		register(pi);
		const ctx = fakeCtx(sid, root);
		const prompt = expandSkillCommand("/skill:progress pj:demo-project check");
		expect(prompt.startsWith('<skill name="progress"')).toBe(true);
		const event = { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
		const result = await handlers.get("before_agent_start")?.(event, ctx);
		expect(String(result?.message?.content ?? "")).not.toContain("current_project=demo-project");
		expect(stateProject(sid)).not.toBe("demo-project");
	});

	it("changes the additionalContext when TASKFLOW_GUIDELINES_REMINDER=manifest", async () => {
		const sid = freshSessionId();
		const stateFile = join(root, "_projects", "_state", `${sid}.json`);
		const seeded = {
			project: "demo-project",
			rules_loaded: true,
			indexed_project: "demo-project",
			guidelines_loaded: true,
			project_rules_indexed: "demo-project",
			origin: "cc",
		};
		const event = { type: "before_agent_start", messageType: "user", prompt: "continue please", systemPrompt: "", systemPromptOptions: {} };

		writeFileSync(stateFile, JSON.stringify(seeded), "utf-8");
		const full = fakePi();
		register(full.pi);
		const defaultResult = await full.handlers.get("before_agent_start")?.(event, fakeCtx(sid, root));

		writeFileSync(stateFile, JSON.stringify(seeded), "utf-8");
		const manifest = fakePi();
		register(manifest.pi, { TASKFLOW_GUIDELINES_REMINDER: "manifest" });
		const manifestResult = await manifest.handlers.get("before_agent_start")?.(event, fakeCtx(sid, root));

		expect(typeof defaultResult?.message?.content).toBe("string");
		expect(typeof manifestResult?.message?.content).toBe("string");
		expect(manifestResult?.message?.content).not.toBe(defaultResult?.message?.content);
	});

	it("caps the number of stale state files removed at TASKFLOW_SWEEP_MAX (session_progress_capture.py)", async () => {
		const staleDir = join(root, "_projects", "_state");
		const staleIds = [
			"11111111-1111-7111-8111-111111111101",
			"11111111-1111-7111-8111-111111111102",
			"11111111-1111-7111-8111-111111111103",
		];
		const past = new Date(Date.now() - 10 * 86400 * 1000);
		for (const id of staleIds) {
			const f = join(staleDir, `${id}.json`);
			writeFileSync(f, JSON.stringify({ project: "" }), "utf-8");
			utimesSync(f, past, past);
		}
		const { pi, handlers } = fakePi();
		register(pi, { TASKFLOW_SWEEP_MAX: "1" });
		const event = { type: "agent_end", messages: [] };
		await handlers.get("agent_end")?.(event, fakeCtx(freshSessionId(), root));
		const remaining = staleIds.filter((id) => existsSync(join(staleDir, `${id}.json`)));
		expect(remaining.length).toBe(2);
	});

	function precompactEvent(reason: "manual" | "threshold" | "overflow" = "manual") {
		return {
			type: "session_before_compact",
			preparation: {} as never,
			branchEntries: [],
			customInstructions: undefined,
			reason,
			willRetry: false,
			signal: new AbortController().signal,
		};
	}

	it("returns nothing for the common case with no pending progress (precompact_flush.py)", async () => {
		const sid = freshSessionId();
		writeFileSync(join(root, "_projects", "_state", `${sid}.json`), JSON.stringify({ project: "demo-project" }), "utf-8");
		mkdirSync(join(root, "_projects", "demo-project"), { recursive: true });
		const { pi, handlers } = fakePi();
		register(pi);
		const result = await handlers.get("session_before_compact")?.(precompactEvent(), fakeCtx(sid, root));
		expect(result).toBeUndefined();
	});

	it("classifies a pending-progress line as text and drops it when ctx.model is unset (precompact_flush.py)", async () => {
		const sid = freshSessionId();
		writeFileSync(join(root, "_projects", "_state", `${sid}.json`), JSON.stringify({ project: "demo-project" }), "utf-8");
		const taskDir = join(root, "_projects", "demo-project", "tasks", "1_in_progress");
		mkdirSync(taskDir, { recursive: true });
		const taskPath = join(taskDir, "demo-task.md");
		writeFileSync(taskPath, "# Demo task\n\nSome unlogged work.\n", "utf-8");
		writeFileSync(
			join(root, "_projects", "_state", `${sid}.touched`),
			"_projects/demo-project/tasks/1_in_progress/demo-task.md\n",
			"utf-8",
		);
		const warnings: string[] = [];
		const { pi, handlers } = fakePi();
		registerHandlers(pi, {
			vendorRoot: VENDOR_ROOT,
			env: undefined,
			mode: "full",
			onProjectResolved: undefined,
			log: (level, message) => {
				if (level === "warn") {
					warnings.push(message);
				}
			},
		});
		const ctx = { ...fakeCtx(sid, root), model: undefined };
		const result = await handlers.get("session_before_compact")?.(precompactEvent(), ctx);
		expect(result).toBeUndefined();
		expect(warnings.some((w) => w.includes("PreCompact save-instruction line dropped"))).toBe(true);
		expect(readFileSync(taskPath, "utf-8")).toContain("summary pending");
	});

	it("substitutes the parent session id for a child-ledger tool_result (touched_capture.py)", async () => {
		const parentSid = freshSessionId();
		const childSid = freshSessionId();
		writeFileSync(join(root, "_projects", "_state", `${parentSid}.json`), "{}", "utf-8");
		const { pi, handlers } = fakePi();
		registerHandlers(pi, {
			vendorRoot: VENDOR_ROOT,
			env: undefined,
			mode: "child-ledger",
			onProjectResolved: undefined,
			log: () => {},
		});
		const event = {
			type: "tool_result",
			toolCallId: "t1",
			toolName: "write",
			input: { path: "project-notes/specs/child-demo.md", content: "hello from child" },
			content: [],
			isError: false,
		};
		const ctx = {
			...fakeCtx(childSid, root),
			sessionManager: {
				getSessionId: () => childSid,
				getSessionFile: () => undefined,
				getEntries: () => [{ type: "custom", customType: "session-lineage", data: { parentSessionId: parentSid } }],
			},
		};
		await handlers.get("tool_result")?.(event, ctx);
		const parentTouched = readFileSync(join(root, "_projects", "_state", `${parentSid}.touched`), "utf-8");
		expect(parentTouched).toContain("project-notes/specs/child-demo.md");
		expect(existsSync(join(root, "_projects", "_state", `${childSid}.touched`))).toBe(false);
	});

	it("does nothing for a child-ledger tool_result with no lineage entry (in-memory child)", async () => {
		const childSid = freshSessionId();
		writeFileSync(join(root, "_projects", "_state", `${childSid}.json`), "{}", "utf-8");
		const { pi, handlers } = fakePi();
		registerHandlers(pi, {
			vendorRoot: VENDOR_ROOT,
			env: undefined,
			mode: "child-ledger",
			onProjectResolved: undefined,
			log: () => {},
		});
		const event = {
			type: "tool_result",
			toolCallId: "t1",
			toolName: "write",
			input: { path: "project-notes/specs/orphan.md", content: "hello" },
			content: [],
			isError: false,
		};
		const ctx = {
			...fakeCtx(childSid, root),
			sessionManager: { getSessionId: () => childSid, getSessionFile: () => undefined, getEntries: () => [] },
		};
		await handlers.get("tool_result")?.(event, ctx);
		expect(existsSync(join(root, "_projects", "_state", `${childSid}.touched`))).toBe(false);
	});

	it("denies a child-ledger Grep over project-notes/ with no lineage entry, with the gate's own reason (notes_scan_gate.py)", async () => {
		const { pi, handlers } = fakePi();
		registerChildLedger(pi);
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "project-notes/foo.md", pattern: "widget" },
		};
		const result = await handlers.get("tool_call")?.(event, inMemoryChildCtx(freshSessionId()));
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("Grep over project-notes/ without `::`");
	});

	it("lets a child-ledger :: symbol Grep and a Grep of one existing note through", async () => {
		const specs = join(root, "_projects", "gate-project", "project-notes", "specs");
		mkdirSync(specs, { recursive: true });
		writeFileSync(join(specs, "one.md"), "anchors: []\n", "utf-8");
		const { pi, handlers } = fakePi();
		registerChildLedger(pi);
		expect(handlers.has("tool_call")).toBe(true);
		const symbol = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "grep",
			input: { path: "project-notes/foo.md", pattern: "foo.md::widget" },
		};
		const oneFile = {
			type: "tool_call",
			toolCallId: "t2",
			toolName: "grep",
			input: { path: "_projects/gate-project/project-notes/specs/one.md", pattern: "^anchors:" },
		};
		expect(await handlers.get("tool_call")?.(symbol, inMemoryChildCtx(freshSessionId()))).toBeUndefined();
		expect(await handlers.get("tool_call")?.(oneFile, inMemoryChildCtx(freshSessionId()))).toBeUndefined();
	});

	describe("child-ledger before_agent_start (child_context.py)", () => {
		const PARENT_SID = "33333333-3333-7333-8333-333333333301";

		beforeEach(() => {
			const project = join(root, "_projects", "demo-project");
			mkdirSync(project, { recursive: true });
			writeFileSync(join(project, "index.md"), "# demo-project\n\nindex marker line\n", "utf-8");
			writeFileSync(
				join(project, "rules.md"),
				"---\ninject_every_turn: false\n---\n\n# Rules\n\n- rules marker line\n",
				"utf-8",
			);
			writeFileSync(join(stateDir(), `${PARENT_SID}.json`), JSON.stringify({ project: "other" }), "utf-8");
			writeFileSync(join(stateDir(), `${PARENT_SID}.touched`), "a.md\n", "utf-8");
		});

		function stateSnapshot(): [string, string][] {
			return readdirSync(stateDir())
				.sort()
				.map((name) => [name, readFileSync(join(stateDir(), name), "utf-8")]);
		}

		function userRun(prompt: string) {
			return { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
		}

		it("gives a child whose prompt names a project that project's index and rules, and leaves _projects/_state alone", async () => {
			const before = stateSnapshot();
			const { pi, handlers } = fakePi();
			registerChildLedger(pi);
			const result = await handlers.get("before_agent_start")?.(
				userRun("Task: pj:demo-project\nSummarize the project."),
				inMemoryChildCtx(freshSessionId()),
			);
			const content = String(result?.message?.content ?? "");
			expect({ customType: result?.message?.customType, display: result?.message?.display }).toEqual({
				customType: "taskflow-child-context",
				display: false,
			});
			expect(content.startsWith("[Project Context: demo-project] ")).toBe(true);
			expect(content).toContain("[Project Index: demo-project]\n# demo-project\n\nindex marker line");
			expect(content).toContain("[Project Rules: demo-project]");
			expect(content).toContain("- rules marker line");
			expect(content).not.toContain("inject_every_turn");
			expect(content).not.toContain("[Progress Session] session_id=");
			expect(stateSnapshot()).toEqual(before);
		});

		it("gives a child whose prompt names no project nothing, and leaves _projects/_state alone", async () => {
			const before = stateSnapshot();
			const { pi, handlers } = fakePi();
			registerChildLedger(pi);
			const result = await handlers.get("before_agent_start")?.(
				userRun("Task: Summarize the project."),
				inMemoryChildCtx(freshSessionId()),
			);
			expect(result).toBeUndefined();
			expect(stateSnapshot()).toEqual(before);
		});

		it("gives a child the Agent tool started nothing, even when its prompt names a project", async () => {
			const before = stateSnapshot();
			const { pi, handlers } = fakePi();
			registerChildLedger(pi);
			const sid = freshSessionId();
			const marker = { type: "custom", customType: "taskflow-agent", data: { name: "project-router" } };
			const ctx = {
				...inMemoryChildCtx(sid),
				sessionManager: { getSessionId: () => sid, getSessionFile: () => undefined, getEntries: () => [marker] },
			};
			const result = await handlers.get("before_agent_start")?.(userRun("Task: pj:demo-project\nRoute."), ctx);
			expect(result).toBeUndefined();
			expect(stateSnapshot()).toEqual(before);
		});

		it("runs session_init.py, not child_context.py, for the same prompt in full mode", async () => {
			const sid = freshSessionId();
			const { pi, handlers } = fakePi();
			register(pi);
			const result = await handlers.get("before_agent_start")?.(
				userRun("Task: pj:demo-project\nSummarize the project."),
				fakeCtx(sid, root),
			);
			expect(result?.message?.customType).toBe("taskflow-context");
			expect(String(result?.message?.content ?? "")).not.toContain("[Project Context: demo-project]");
			expect(stateProject(sid)).toBe("demo-project");
		});
	});

	it("runs notes_index_reminder.py for a full-mode write under project-notes/ but not for a child-ledger one", async () => {
		const event = {
			type: "tool_call",
			toolCallId: "t1",
			toolName: "write",
			input: { path: "_projects/demo/project-notes/specs/x.md", content: "hello" },
		};
		const ranReminder = (logs: string[]) => logs.some((line) => line.includes("notes_index_reminder.py"));

		const full = fakePi();
		const fullLogs: string[] = [];
		registerHandlers(full.pi, {
			vendorRoot: VENDOR_ROOT,
			env: undefined,
			mode: "full",
			onProjectResolved: undefined,
			log: (_level, message) => fullLogs.push(message),
		});
		await full.handlers.get("tool_call")?.(event, fakeCtx(freshSessionId(), root));
		expect(full.sent.map(([message]) => message.customType)).toEqual(["taskflow-reminder"]);
		expect(ranReminder(fullLogs)).toBe(true);

		const child = fakePi();
		const childLogs: string[] = [];
		registerChildLedger(child.pi, (_level, message) => childLogs.push(message));
		expect(child.handlers.has("tool_call")).toBe(true);
		const result = await child.handlers.get("tool_call")?.(event, inMemoryChildCtx(freshSessionId()));
		expect(result).toBeUndefined();
		expect(child.sent).toEqual([]);
		expect(ranReminder(childLogs)).toBe(false);
	});

	it("still runs the hook and keeps hooks enabled when ctx.signal is already aborted", async () => {
		const sid = freshSessionId();
		writeFileSync(join(stateDir(), `${sid}.json`), "{}", "utf-8");
		const { pi, handlers, sent } = fakePi();
		register(pi);
		const abortedCtx = { ...fakeCtx(sid, root), signal: abortedSignal() };
		await handlers.get("tool_result")?.(writeResult("project-notes/specs/aborted.md"), abortedCtx);
		await handlers.get("tool_result")?.(writeResult("project-notes/specs/after-abort.md"), fakeCtx(sid, root));
		expect(ledgerLines(sid, "touched")).toEqual(["project-notes/specs/aborted.md", "project-notes/specs/after-abort.md"]);
		expect(sent.filter(([message]) => message.customType === "taskflow-hook-error")).toEqual([]);
	});

	it("skips the PostToolUse hooks for a failed tool", async () => {
		const sid = freshSessionId();
		writeFileSync(join(stateDir(), `${sid}.json`), "{}", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi);
		const ctx = fakeCtx(sid, root);
		const failedWrite = { ...writeResult("project-notes/specs/failed.md"), isError: true };
		const failedRead = { ...readResult("project-notes/specs/failed.md"), isError: true };
		const writeOutcome = await handlers.get("tool_result")?.(failedWrite, ctx);
		await handlers.get("tool_result")?.(failedRead, ctx);
		expect(writeOutcome).toBeUndefined();
		expect({ touched: ledgerLines(sid, "touched"), reads: ledgerLines(sid, "reads") }).toEqual({
			touched: [],
			reads: [],
		});
	});

	it("records a successful read in .reads (read_capture.py)", async () => {
		const sid = freshSessionId();
		writeFileSync(join(stateDir(), `${sid}.json`), "{}", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi);
		await handlers.get("tool_result")?.(readResult("project-notes/specs/read-ok.md"), fakeCtx(sid, root));
		expect(ledgerLines(sid, "reads")).toEqual(["project-notes/specs/read-ok.md"]);
	});

	it("records a relative write from a cwd below the state root as a state-root-relative path", async () => {
		const sid = freshSessionId();
		writeFileSync(join(stateDir(), `${sid}.json`), "{}", "utf-8");
		const projectDir = join(root, "_projects", "demo-project");
		mkdirSync(projectDir, { recursive: true });
		const { pi, handlers } = fakePi();
		register(pi);
		await handlers.get("tool_result")?.(writeResult("project-notes/specs/relative.md"), fakeCtx(sid, projectDir));
		expect(ledgerLines(sid, "touched")).toEqual(["_projects/demo-project/project-notes/specs/relative.md"]);
	});

	it.each(["aborted", "error"])(
		"does not run the Stop hook when the last assistant message stopped with %s",
		async (stopReason) => {
			seedStaleStateFiles();
			const { pi, handlers } = fakePi();
			register(pi, { TASKFLOW_SWEEP_MAX: "1", CLAUDE_CONFIG_DIR: emptyClaudeConfigDir() });
			const event = { type: "agent_end", messages: [USER_MESSAGE, assistantMessage(stopReason)] };
			await handlers.get("agent_end")?.(event, fakeCtx(freshSessionId(), root));
			expect(remainingStaleStateFiles()).toBe(STALE_STATE_IDS.length);
		},
	);

	it("does not run the Stop hook when the run was aborted during a tool call", async () => {
		seedStaleStateFiles();
		const { pi, handlers } = fakePi();
		register(pi, { TASKFLOW_SWEEP_MAX: "1", CLAUDE_CONFIG_DIR: emptyClaudeConfigDir() });
		const toolResultMessage = {
			role: "toolResult",
			toolCallId: "t1",
			toolName: "bash",
			content: [{ type: "text", text: "interrupted" }],
			isError: true,
		};
		const event = { type: "agent_end", messages: [USER_MESSAGE, assistantMessage("toolUse"), toolResultMessage] };
		await handlers.get("agent_end")?.(event, { ...fakeCtx(freshSessionId(), root), signal: abortedSignal() });
		expect(remainingStaleStateFiles()).toBe(STALE_STATE_IDS.length);
	});

	it("runs the Stop hook after a normal stop", async () => {
		seedStaleStateFiles();
		const { pi, handlers } = fakePi();
		register(pi, { TASKFLOW_SWEEP_MAX: "1", CLAUDE_CONFIG_DIR: emptyClaudeConfigDir() });
		const event = { type: "agent_end", messages: [USER_MESSAGE, assistantMessage("stop")] };
		await handlers.get("agent_end")?.(event, fakeCtx(freshSessionId(), root));
		expect(remainingStaleStateFiles()).toBe(STALE_STATE_IDS.length - 1);
	});

	it("does not copy recent CC plan files into the project", async () => {
		const sid = freshSessionId();
		writeFileSync(join(stateDir(), `${sid}.json`), JSON.stringify({ project: "demo-project" }), "utf-8");
		mkdirSync(join(root, "_projects", "demo-project"), { recursive: true });
		const configDir = emptyClaudeConfigDir();
		mkdirSync(join(configDir, "plans"));
		writeFileSync(join(configDir, "plans", "recent-plan.md"), "# plan\n", "utf-8");
		const { pi, handlers } = fakePi();
		register(pi, { CLAUDE_CONFIG_DIR: configDir });
		const event = { type: "agent_end", messages: [USER_MESSAGE, assistantMessage("stop")] };
		await handlers.get("agent_end")?.(event, fakeCtx(sid, root));
		expect(existsSync(join(root, "_projects", "demo-project", "plans", "recent-plan.md"))).toBe(false);
	});

	async function runManualCompaction(
		provider: object | undefined,
		{
			model: modelFields = {},
			settings = {},
			auth = RESOLVED_AUTH,
		}: { model?: Partial<typeof TEST_MODEL>; settings?: Record<string, unknown>; auth?: object } = {},
	) {
		const sid = freshSessionId();
		seedPendingProgress(sid);
		const warnings: string[] = [];
		const { pi, handlers } = fakePi(settings);
		registerHandlers(pi, {
			vendorRoot: VENDOR_ROOT,
			env: undefined,
			mode: "full",
			onProjectResolved: undefined,
			log: (level, message) => {
				if (level === "warn") {
					warnings.push(message);
				}
			},
		});
		const model = { ...TEST_MODEL, ...modelFields };
		const ctx = {
			...fakeCtx(sid, root),
			model,
			modelRegistry: {
				getProvider: (name: string) => (name === model.provider ? provider : undefined),
				getApiKeyAndHeaders: async () => auth,
			},
		};
		const event = {
			...precompactEvent("manual"),
			preparation: compactionPreparation(),
			customInstructions: MANUAL_INSTRUCTIONS,
		};
		const result = await handlers.get("session_before_compact")?.(event, ctx);
		return { result, warnings, model };
	}

	it("summarizes through the model provider's streamSimple when the flush hook asks to preserve progress", async () => {
		const { provider, calls } = recordingProvider();
		const { result } = await runManualCompaction(provider);
		expect({ boundToProvider: calls.map((call) => call.self === provider), summary: result?.compaction?.summary }).toEqual({
			boundToProvider: [true],
			summary: expect.stringContaining(SUMMARY_TEXT),
		});
	});

	it("puts the manual /compact instructions and the hook's line into the summary instructions", async () => {
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider);
		expect(calls.map(summaryPrompt)).toEqual([
			expect.stringContaining(`Additional focus: ${MANUAL_INSTRUCTIONS}\n\nPreserve verbatim in the summary`),
		]);
	});

	it("passes the resolved auth to the provider, with its baseUrl on a copy of the model", async () => {
		const { provider, calls } = recordingProvider();
		const { model } = await runManualCompaction(provider);
		const requests = calls.map((call) => ({
			baseUrl: call.model.baseUrl,
			apiKey: call.options.apiKey,
			headers: call.options.headers,
			env: call.options.env,
		}));
		expect(requests).toEqual([
			{ baseUrl: RESOLVED_AUTH.baseUrl, apiKey: "test-key", headers: { "x-test": "1" }, env: { TEST_ENV: "1" } },
		]);
		expect(model.baseUrl).toBe(TEST_MODEL.baseUrl);
	});

	it("sends Pi's default client identity and attribution", async () => {
		vi.stubEnv("PI_TELEMETRY", undefined);
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider);
		expect(calls.map((call) => call.options.identity)).toEqual([
			{ userAgent: "detailed", version: VERSION, client: "pi-coding-agent", attribution: PI_ATTRIBUTION },
		]);
	});

	it.each([undefined, "0", "1"])("ignores legacy telemetry settings with PI_TELEMETRY=%s", async (value) => {
		vi.stubEnv("PI_TELEMETRY", value);
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider, { settings: { enableInstallTelemetry: false } });
		expect(calls.map((call) => call.options.identity)).toEqual([
			{ userAgent: "detailed", version: VERSION, client: "pi-coding-agent", attribution: PI_ATTRIBUTION },
		]);
	});

	it("sends no headers when the resolved auth has none and the model is not OpenCode", async () => {
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider, { auth: { ...RESOLVED_AUTH, headers: undefined } });
		expect(calls.map((call) => call.options.headers)).toEqual([undefined]);
	});

	it("adds OpenCode's session header with the summary request's session id for a request to OpenCode", async () => {
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider, { model: { provider: "opencode" } });
		expect(calls.map((call) => ({ headers: call.options.headers, sessionId: call.options.sessionId }))).toEqual([
			{
				headers: { "x-opencode-session": calls[0]?.options.sessionId, "x-test": "1" },
				sessionId: expect.any(String),
			},
		]);
	});

	it("keeps a resolved OpenCode session header, whatever its case, over the one it adds", async () => {
		const { provider, calls } = recordingProvider();
		await runManualCompaction(provider, {
			model: { provider: "opencode" },
			auth: { ...RESOLVED_AUTH, headers: { "X-OpenCode-Session": "resolved" } },
		});
		expect(calls.map((call) => call.options.headers)).toEqual([{ "X-OpenCode-Session": "resolved" }]);
	});

	it("falls back to the default compaction with one warning when the model's provider is not found", async () => {
		const { result, warnings } = await runManualCompaction(undefined);
		expect({ result, warnings: warnings.length }).toEqual({ result: undefined, warnings: 1 });
	});
});

function treeHashes(dir: string, base = dir): Map<string, string> {
	const out = new Map<string, string>();
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			for (const [path, hash] of treeHashes(full, base)) {
				out.set(path, hash);
			}
		} else {
			out.set(full.slice(base.length), createHash("sha256").update(readFileSync(full)).digest("hex"));
		}
	}
	return out;
}

describe.skipIf(!HAS_UV)("read-only mode through the adapter against the real vendored hooks", () => {
	const PROJECT = "demo-project";
	let sharedStateDir: string;

	beforeEach(() => {
		const project = join(root, "_projects", PROJECT);
		mkdirSync(join(project, "tasks", "1_in_progress"), { recursive: true });
		writeFileSync(join(project, "index.md"), `# ${PROJECT}\n\nindex marker line\n`, "utf-8");
		writeFileSync(join(project, "rules.md"), "---\ninject_every_turn: false\n---\n\n# Rules\n\n- rules marker line\n", "utf-8");
		writeFileSync(join(project, "tasks", "1_in_progress", "demo-task.md"), "# Demo task\n\nbody\n", "utf-8");
		sharedStateDir = join(root, "shared-state");
		mkdirSync(sharedStateDir, { recursive: true });
	});

	async function runSession(env: Record<string, string>, sid: string) {
		const { pi, handlers } = fakePi();
		const resolved: [string, string][] = [];
		registerHandlers(pi, {
			vendorRoot: VENDOR_ROOT,
			env,
			mode: "full",
			onProjectResolved: (project, sessionId) => resolved.push([project, sessionId]),
			log: () => {},
		});
		const ctx = fakeCtx(sid, root);
		const start = await handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", messageType: "user", prompt: `pj:${PROJECT} please help`, systemPrompt: "", systemPromptOptions: {} },
			ctx,
		);
		await handlers.get("tool_result")?.(
			writeResult(join(root, "_projects", PROJECT, "tasks", "1_in_progress", "demo-task.md")),
			ctx,
		);
		await handlers.get("agent_end")?.({ type: "agent_end", messages: [USER_MESSAGE, assistantMessage("stop")] }, ctx);
		await handlers.get("session_compact")?.({ type: "session_compact" }, ctx);
		return { start, resolved };
	}

	it("writes nothing under _projects, keeps its state in TASKFLOW_STATE_DIR, and reports the project from there", async () => {
		const sid = freshSessionId();
		const env = { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: sharedStateDir };
		const before = treeHashes(join(root, "_projects"));
		const { start, resolved } = await runSession(env, sid);
		expect(String(start?.message?.content), "the read-only notice reaches the model").toContain("[taskflow read-only]");
		expect(String(start?.message?.content)).toContain("index marker line");
		expect(treeHashes(join(root, "_projects")), "file list and sha256 under _projects are unchanged").toEqual(before);
		expect(existsSync(join(sharedStateDir, `${sid}.json`))).toBe(true);
		expect(JSON.parse(readFileSync(join(sharedStateDir, `${sid}.json`), "utf-8")).project).toBe(PROJECT);
		expect(readProjectFromState(root, sid, env)).toBe(PROJECT);
		expect(resolved).toEqual([[PROJECT, sid]]);
	});

	it("writes nothing under _projects and keeps no state when TASKFLOW_STATE_DIR is unset", async () => {
		const sid = freshSessionId();
		const before = treeHashes(join(root, "_projects"));
		const { start, resolved } = await runSession({ TASKFLOW_READONLY: "1" }, sid);
		expect(String(start?.message?.content)).toContain("[taskflow read-only]");
		expect(treeHashes(join(root, "_projects"))).toEqual(before);
		expect(readdirSync(sharedStateDir)).toEqual([]);
		expect(resolved, "no state means nothing to report").toEqual([]);
	});

	it("changes _projects for the same run when the mode is off, so the snapshot can see a write (control)", async () => {
		const sid = freshSessionId();
		const before = treeHashes(join(root, "_projects"));
		await runSession({ TASKFLOW_READONLY: "0", TASKFLOW_STATE_DIR: sharedStateDir }, sid);
		const after = treeHashes(join(root, "_projects"));
		expect([...after.keys()].filter((path) => !before.has(path)).length, "files the run created").toBeGreaterThan(0);
		expect(readdirSync(sharedStateDir), "TASKFLOW_STATE_DIR is ignored outside the mode").toEqual([]);
	});
});

describe.skipIf(!HAS_UV)("read-only mode on a hook view against the real vendored hooks", () => {
	const PROJECT = "demo-project";
	const OWNER_MARKER = "owner-only marker line";
	const VIEW_MARKER = "view-only marker line";
	let sharedStateDir: string;
	let viewsRoot: string;

	beforeEach(() => {
		const project = join(root, "_projects", PROJECT);
		mkdirSync(join(project, "tasks", "1_in_progress"), { recursive: true });
		mkdirSync(join(project, "project-notes"), { recursive: true });
		writeFileSync(join(project, "index.md"), `# ${PROJECT}\n\n${OWNER_MARKER}\n`, "utf-8");
		writeFileSync(join(project, "rules.md"), "---\ninject_every_turn: false\n---\n\n# Rules\n\n- owner rules line\n", "utf-8");
		writeFileSync(join(project, "project-notes", "a.md"), "# a\n", "utf-8");
		writeFileSync(join(project, "project-notes", "b.md"), "# b\n", "utf-8");
		sharedStateDir = join(root, "shared-state");
		mkdirSync(sharedStateDir, { recursive: true });
		viewsRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-hooks-views-")));
	});

	afterEach(() => {
		rmSync(viewsRoot, { recursive: true, force: true });
	});

	function viewMaker() {
		const calls: { cwd: string; includeProjectFiles: boolean; viewCwd: string }[] = [];
		const prepare = (cwd: string, includeProjectFiles: boolean) => {
			const viewCwd = join(viewsRoot, `view-${calls.length + 1}`);
			calls.push({ cwd, includeProjectFiles, viewCwd });
			mkdirSync(join(viewCwd, "_projects", "_state"), { recursive: true });
			if (includeProjectFiles) {
				const project = join(viewCwd, "_projects", PROJECT);
				mkdirSync(project, { recursive: true });
				writeFileSync(join(project, "index.md"), `# ${PROJECT}\n\n${VIEW_MARKER}\n`, "utf-8");
				writeFileSync(join(project, "rules.md"), "---\ninject_every_turn: false\n---\n\n# Rules\n\n- view rules line\n", "utf-8");
			}
			return { cwd: viewCwd, dispose: () => rmSync(viewCwd, { recursive: true, force: true }) };
		};
		return { prepare, calls };
	}

	function registerOnView(
		pi: any,
		prepareHookView: ((cwd: string, includeProjectFiles: boolean) => any) | undefined,
		mode: "full" | "child-ledger" = "full",
	) {
		const env = { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: sharedStateDir };
		registerHandlers(pi, { vendorRoot: VENDOR_ROOT, env, mode, onProjectResolved: undefined, log: () => {}, prepareHookView });
	}

	function ctxWithTranscript(sessionId: string, cwd: string, transcript: string | undefined) {
		return {
			...fakeCtx(sessionId, cwd),
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => transcript,
				getEntries: () => [],
			},
		};
	}

	function promptEvent(prompt: string) {
		return { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} };
	}

	it("injects the view's project, not the owner's, and writes nothing under the owner's _projects", async () => {
		const sid = freshSessionId();
		const view = viewMaker();
		const { pi, handlers } = fakePi();
		registerOnView(pi, view.prepare);
		const before = treeHashes(join(root, "_projects"));
		const start = await handlers.get("before_agent_start")?.(promptEvent(`pj:${PROJECT} please help`), fakeCtx(sid, root));
		const injected = String(start?.message?.content);
		expect(injected).toContain("[taskflow read-only]");
		expect(injected).toContain(VIEW_MARKER);
		expect(injected).not.toContain(OWNER_MARKER);
		expect(treeHashes(join(root, "_projects"))).toEqual(before);
		expect(view.calls.map(({ cwd, includeProjectFiles }) => ({ cwd, includeProjectFiles }))).toEqual([
			{ cwd: root, includeProjectFiles: true },
		]);
		expect(existsSync(view.calls[0].viewCwd), "the view is released once the hook has run").toBe(false);
		expect(JSON.parse(readFileSync(join(sharedStateDir, `${sid}.json`), "utf-8")).project).toBe(PROJECT);
	});

	it("reads the owner's project when the same prompt runs without a view (control)", async () => {
		const sid = freshSessionId();
		const { pi, handlers } = fakePi();
		registerOnView(pi, undefined);
		const start = await handlers.get("before_agent_start")?.(promptEvent(`pj:${PROJECT} please help`), fakeCtx(sid, root));
		expect(String(start?.message?.content)).toContain(OWNER_MARKER);
	});

	describe("with a transcript that names a parent session", () => {
		const PARENT_ID = "aaaaaaaa-aaaa-7aaa-8aaa-000000000001";
		let transcript: string;

		beforeEach(() => {
			transcript = join(root, "owner-session.jsonl");
			writeFileSync(
				transcript,
				`${JSON.stringify({ type: "user", message: { content: `[Progress Session] session_id=${PARENT_ID}` } })}\n`,
				"utf-8",
			);
			writeFileSync(join(sharedStateDir, `${PARENT_ID}.json`), JSON.stringify({ project: "parent-project" }), "utf-8");
		});

		async function firstTurnState(sid: string, prepareHookView: Parameters<typeof registerOnView>[1]) {
			const { pi, handlers } = fakePi();
			registerOnView(pi, prepareHookView);
			await handlers.get("before_agent_start")?.(promptEvent(`pj:${PROJECT} hi`), ctxWithTranscript(sid, root, transcript));
			return JSON.parse(readFileSync(join(sharedStateDir, `${sid}.json`), "utf-8"));
		}

		it("lets the hook find the parent without a view (control: the probe can see the transcript)", async () => {
			expect((await firstTurnState(freshSessionId(), undefined)).parent_session_id).toBe(PARENT_ID);
		});

		it("gives the hook no transcript in a view, so it finds no parent", async () => {
			const state = await firstTurnState(freshSessionId(), viewMaker().prepare);
			expect(state.parent_session_id).toBeUndefined();
			expect(state.project).toBe(PROJECT);
		});
	});

	it("runs every other vendored hook in a view without touching the owner's tree, and releases every view", async () => {
		const sid = freshSessionId();
		const view = viewMaker();
		const { pi, handlers } = fakePi();
		registerOnView(pi, view.prepare);
		const ctx = fakeCtx(sid, root);
		const ownerFile = join(root, "_projects", PROJECT, "index.md");
		const ownerNote = join(root, "_projects", PROJECT, "project-notes", "a.md");
		const before = treeHashes(root);
		const errors: unknown[] = [];
		for (const run of [
			() => handlers.get("before_agent_start")?.(promptEvent(`pj:${PROJECT} go`), ctx),
			() => handlers.get("tool_call")?.({ type: "tool_call", toolCallId: "c1", toolName: "write", input: { path: ownerFile, content: "x" } }, ctx),
			() => handlers.get("tool_result")?.(writeResult(ownerFile), ctx),
			() => handlers.get("tool_result")?.(readResult(ownerNote), ctx),
			() => handlers.get("tool_result")?.({ ...readResult(ownerNote), toolName: "bash", input: { command: `echo hi > ${ownerFile}` } }, ctx),
			() => handlers.get("agent_end")?.({ type: "agent_end", messages: [USER_MESSAGE, assistantMessage("stop")] }, ctx),
			() => handlers.get("session_before_compact")?.({ type: "session_before_compact", reason: "manual", customInstructions: undefined, preparation: {}, signal: undefined }, ctx),
			() => handlers.get("session_compact")?.({ type: "session_compact" }, ctx),
		]) {
			try {
				await run();
			} catch (err) {
				errors.push(err);
			}
		}
		expect(errors).toEqual([]);
		expect(view.calls.map((call) => call.includeProjectFiles)).toEqual([
			true,
			...Array(view.calls.length - 1).fill(false),
		]);
		expect(view.calls.length, "one view per hook entry that ran").toBeGreaterThan(5);
		expect(view.calls.every((call) => call.cwd === root)).toBe(true);
		expect(readdirSync(viewsRoot), "every view was released").toEqual([]);
		const after = treeHashes(root);
		const changed = [...after.keys()].filter((path) => before.get(path) !== after.get(path));
		expect(changed.length, "the run did change something, so the comparison can see a write").toBeGreaterThan(0);
		expect(changed.every((path) => path.replaceAll("\\", "/").startsWith("/shared-state/"))).toBe(true);
	});

	describe("the Grep gate keeps judging the session's own directory", () => {
		const notesDir = () => join(root, "_projects", PROJECT, "project-notes");
		const grep = (input: Record<string, unknown>) => ({ type: "tool_call", toolCallId: "g1", toolName: "grep", input });

		async function gate(cwd: string, input: Record<string, unknown>) {
			const view = viewMaker();
			const { pi, handlers } = fakePi();
			registerOnView(pi, view.prepare);
			const result = await handlers.get("tool_call")?.(grep(input), fakeCtx(freshSessionId(), cwd));
			expect(view.calls.map(({ includeProjectFiles }) => includeProjectFiles)).toEqual([false]);
			return result;
		}

		it("denies a path-less Grep when the session's cwd is inside project-notes/", async () => {
			expect(await gate(notesDir(), { pattern: "needle" })).toMatchObject({ block: true });
		});

		it("denies a directory Grep inside project-notes/", async () => {
			expect(await gate(root, { pattern: "needle", path: notesDir() })).toMatchObject({ block: true });
		});

		it("passes a symbol Grep, and a Grep of one existing note, which the gate can see on disk", async () => {
			expect(await gate(notesDir(), { pattern: "a.md::sym" })).toBeUndefined();
			expect(await gate(root, { pattern: "needle", path: join(notesDir(), "a.md") })).toBeUndefined();
		});

		it("passes a path-less Grep from a cwd outside project-notes/", async () => {
			expect(await gate(root, { pattern: "needle" })).toBeUndefined();
		});
	});
});
