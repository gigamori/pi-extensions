import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import { createSkillForkExtension } from "../src/skill-fork.js";

const state = vi.hoisted(() => ({
	filePath: "",
	sessionModels: [] as any[],
	hostModels: [
		{ id: "router", provider: "vm", api: "pi-virtual" },
		{ id: "phys-1", provider: "p1", api: "faux" },
	],
}));

vi.mock("../src/skill-fork-registry.js", () => ({
	ForkableSkillRegistry: class {
		getByName() {
			return undefined;
		}
		getByPath(filePath: string) {
			return filePath === state.filePath
				? { name: "worker", filePath: state.filePath, skillDir: path.dirname(state.filePath), scope: "user", declaration: {} }
				: undefined;
		}
	},
}));

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => {
	const core = await importOriginal<any>();
	const runtime = {
		getProvider: (id: string) => (id === "p1" ? { id } : undefined),
		getModel: (provider: string, id: string) => (provider === "p1" && id === "phys-1" ? state.hostModels[1] : undefined),
		getPhysicalModel: (provider: string, id: string) => (provider === "p1" && id === "phys-1" ? state.hostModels[1] : undefined),
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
		getAvailableSnapshot: () => [state.hostModels[1]],
	};
	return {
		...core,
		applyToolClamp: () => [],
		syncHostProviders: () => {},
		getChildServices: async () => ({ modelRuntime: runtime }),
	};
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<any>()),
	createAgentSessionFromServices: async (args: any) => {
		state.sessionModels.push(args.model);
		const listeners = new Set<(event: any) => void>();
		return {
			session: {
				sessionId: args.sessionManager.getSessionId(),
				sessionFile: args.sessionManager.getSessionFile(),
				sessionManager: args.sessionManager,
				subscribe: (listener: (event: any) => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				clearQueue: () => {},
				abortCompaction: () => {},
				abort: async () => {},
				prompt: async () => {
					const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" };
					for (const listener of listeners) listener({ type: "message_end", message });
				},
			},
		};
	},
}));

registerApiProvider({
	api: "faux",
	stream: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
	streamSimple: (() => {
		throw new Error("streams must not open in unit tests");
	}) as any,
} as any);

const VIRTUAL = state.hostModels[0]!;
const PHYSICAL = state.hostModels[1]!;

const warning =
	"virtual model 'vm/router' cannot be routed in a child session — running on 'p1/phys-1', the last physical model that answered";

let directory: string;
let toolResult: (event: any, ctx: any) => Promise<any>;
let sessionStart: (event: any, ctx: any) => unknown;
const warnLog: string[] = [];

function context(branch: unknown[] | undefined, model: unknown = VIRTUAL) {
	return {
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "host",
			getSessionFile: () => undefined,
			...(branch === undefined ? {} : { getBranch: () => branch }),
		},
		model,
		modelRegistry: {
			find: (provider: string, id: string) => state.hostModels.find((m) => m.provider === provider && m.id === id),
		},
		thinkingLevel: undefined,
		signal: undefined,
	};
}

function assistantEntry(model: { id: string; provider: string; api: string }) {
	return {
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: "1970-01-01T00:00:00.000Z",
		message: { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "stop" },
	};
}

const readEvent = () => ({
	toolName: "read",
	input: { path: state.filePath },
	isError: false,
	content: [{ type: "text", text: "---\ncontext: fork\n---\nBody" }],
});

beforeEach(() => {
	directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-virtual-"));
	state.filePath = path.join(directory, "SKILL.md");
	fs.writeFileSync(state.filePath, "---\ncontext: fork\n---\nBody");
	state.sessionModels.length = 0;
	warnLog.length = 0;
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		warnLog.push(String(args[0]));
	});
	const handlers = new Map<string, any>();
	createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false }, stopGraceSeconds: 0.02 })({
		on: (name: string, handler: any) => handlers.set(name, handler),
		sendMessage: vi.fn(),
	} as any);
	toolResult = handlers.get("tool_result");
	sessionStart = handlers.get("session_start");
	sessionStart({}, context([]));
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(directory, { recursive: true, force: true });
});

describe("a fork that inherits a virtual host model", () => {
	it("runs on the physical model that last answered and reports the replacement once", async () => {
		const read = await toolResult(readEvent(), context([assistantEntry(PHYSICAL)]));
		expect(state.sessionModels).toEqual([PHYSICAL]);
		expect(read.content[0].text).toContain(`[skill-fork] warning: ${warning}`);
		expect(warnLog.filter((line) => line.includes("cannot be routed"))).toEqual([`[skill-fork] ${warning}`]);
	});

	it("keeps the virtual model when the host has no response yet", async () => {
		const read = await toolResult(readEvent(), context([]));
		expect(state.sessionModels).toEqual([VIRTUAL]);
		expect(read.content[0].text).not.toContain("cannot be routed");
	});

	it("keeps the virtual model when the host session cannot list its branch", async () => {
		await toolResult(readEvent(), context(undefined));
		expect(state.sessionModels).toEqual([VIRTUAL]);
	});

	it("leaves a physical host model alone", async () => {
		const read = await toolResult(readEvent(), context(undefined, PHYSICAL));
		expect(state.sessionModels).toEqual([PHYSICAL]);
		expect(read.content[0].text).not.toContain("cannot be routed");
	});
});
