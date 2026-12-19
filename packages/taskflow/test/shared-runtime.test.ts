import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	buildChildServicesKey,
	type CachedServices,
	getChildServices,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { RunHookOptions } from "../src/hook-runner.js";
import { createTaskflowExtension } from "../src/index.js";

const fixture = vi.hoisted(() => ({ entries: [] as unknown[] }));

vi.mock("../src/events.js", () => ({ EVENTS: fixture.entries }));

vi.mock("../src/hook-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/hook-runner.js")>();
	const path = await import("node:path");
	const url = await import("node:url");
	const fixturesDir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), "fixtures");
	return {
		...actual,
		runHook: (_scriptRel: string, stdin: unknown, opts: RunHookOptions) =>
			actual.runHook("dummy-hook.mjs", stdin, {
				...opts,
				vendorRoot: fixturesDir,
				command: "this-launcher-does-not-exist-anywhere",
				commandArgs: [],
			}),
	};
});

const TIMEOUT_MS = 30_000;
const CUSTOM_TYPE = "taskflow-hook-error";
const MARKER = "Hooks disabled for this session";
const CLEANUP_HUB = Symbol.for("@gigamori/pi-child-session-core:session-cleanups");

type Faux = ReturnType<typeof fauxProvider>;

interface Gate {
	opened: Promise<void>;
	entered: Promise<void>;
	enter: () => void;
	open: () => void;
}

interface Observed {
	warm: boolean;
	sameBundle: boolean;
	aModelCalls: number;
	aSent: number;
	bSent: number;
	bMarkerEntries: number;
	bSawMarker: boolean;
}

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
	root = realpathSync(mkdtempSync(join(tmpdir(), "taskflow-shared-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(cwd, "note.txt"), "note\n");
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	fixture.entries.push({
		piEvent: "tool_result",
		ccEvent: "PostToolUse",
		match: (toolName: string | undefined) => toolName === "read",
		scripts: ["hooks/read_capture.py"],
		accepts: ["none"],
		apply: () => ({ kind: "none" }),
		modes: ["child-ledger"],
	});
});

afterEach(async () => {
	fixture.entries.length = 0;
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	await removeTree(root);
});

function makeFaux(name: string): Faux {
	return fauxProvider({ provider: `faux-${name}`, api: `faux-${name}-api` });
}

function makeGate(): Gate {
	let open!: () => void;
	let enter!: () => void;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	return { opened, entered, enter, open };
}

function childOptions(lease: boolean) {
	return {
		cwd,
		systemPrompt: "",
		extensionFactories: [createTaskflowExtension({ mode: "child-ledger", log: () => {} })],
		...(lease ? { lease: true } : {}),
	};
}

async function openSession(services: CachedServices, faux: Faux, withLineage: boolean): Promise<AgentSession> {
	services.modelRuntime.registerNativeProvider(faux.provider);
	const sessionManager = SessionManager.inMemory(cwd);
	if (withLineage) {
		sessionManager.appendCustomEntry("session-lineage", {
			kind: "subagent",
			parentSessionId: "parent-session",
			parentSessionPath: join(root, "parent.jsonl"),
			goal: "read a note",
		});
	}
	const created = await createAgentSessionFromServices({ services, model: faux.getModel(), sessionManager });
	return created.session;
}

function readNoteScript(): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" }, { id: "call-1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("a-end"),
		fauxAssistantMessage("a-end"),
	];
}

function recorded(requests: string[], reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep {
	return (context) => {
		requests.push(JSON.stringify(context.messages));
		return reply;
	};
}

function heldScript(requests: string[], gate: Gate): FauxResponseStep[] {
	return [
		async (context) => {
			requests.push(JSON.stringify(context.messages));
			gate.enter();
			await gate.opened;
			return fauxAssistantMessage("b-first");
		},
		recorded(requests, fauxAssistantMessage("b-follow")),
		recorded(requests, fauxAssistantMessage("b-follow")),
		recorded(requests, fauxAssistantMessage("b-follow")),
	];
}

function idleScript(requests: string[]): FauxResponseStep[] {
	return [
		recorded(requests, fauxAssistantMessage("b-first")),
		recorded(requests, fauxAssistantMessage("b-follow")),
		recorded(requests, fauxAssistantMessage("b-follow")),
		recorded(requests, fauxAssistantMessage("b-follow")),
	];
}

function sentCount(spy: MockInstance): number {
	return spy.mock.calls.filter((call) => (call[0] as { customType?: string }).customType === CUSTOM_TYPE).length;
}

function markerEntries(session: AgentSession): number {
	const entries = session.sessionManager.getEntries();
	return entries.filter(
		(entry) => entry.type === "custom_message" && (entry as { customType?: string }).customType === CUSTOM_TYPE,
	).length;
}

async function runAlone(): Promise<{ aModelCalls: number; aSent: number }> {
	const cache = new Map<string, CachedServices>();
	const fauxA = makeFaux("a");
	const services = await getChildServices(cache, childOptions(false));
	const a = await openSession(services, fauxA, true);
	const sendA = vi.spyOn(a, "sendCustomMessage");
	const before = sentCount(sendA);
	fauxA.setResponses(readNoteScript());
	await a.prompt("go");
	await terminateChildSession(a, a.sessionId);
	return { aModelCalls: fauxA.state.callCount, aSent: sentCount(sendA) - before };
}

async function runPair(arm: "concurrent" | "terminated", lease: boolean): Promise<Observed> {
	const cache = new Map<string, CachedServices>();
	const fauxA = makeFaux("a");
	const fauxB = makeFaux("b");
	const options = childOptions(lease);
	const key = buildChildServicesKey(cwd, "", undefined, true);
	const servicesA = await getChildServices(cache, options);
	const a = await openSession(servicesA, fauxA, true);
	const warm = cache.get(key) === servicesA;
	const servicesB = await getChildServices(cache, options);
	const b = await openSession(servicesB, fauxB, false);
	const sendA = vi.spyOn(a, "sendCustomMessage");
	const sendB = vi.spyOn(b, "sendCustomMessage");
	const requestsB: string[] = [];
	const gate = makeGate();

	let running: Promise<void> | undefined;
	if (arm === "concurrent") {
		fauxB.setResponses(heldScript(requestsB, gate));
		running = b.prompt("hold");
		await gate.entered;
		expect(b.isStreaming).toBe(true);
	} else {
		fauxB.setResponses(idleScript(requestsB));
		await b.prompt("finish");
		expect((globalThis as Record<symbol, unknown>)[CLEANUP_HUB]).toBeUndefined();
		await terminateChildSession(b, b.sessionId);
		expect(b.isStreaming).toBe(false);
	}

	const beforeA = sentCount(sendA);
	const beforeB = sentCount(sendB);
	const requestsBefore = requestsB.length;
	fauxA.setResponses(readNoteScript());
	await a.prompt("go");
	if (arm === "concurrent") {
		gate.open();
		await running;
	}
	const observed: Observed = {
		warm,
		sameBundle: servicesA === servicesB,
		aModelCalls: fauxA.state.callCount,
		aSent: sentCount(sendA) - beforeA,
		bSent: sentCount(sendB) - beforeB,
		bMarkerEntries: markerEntries(b),
		bSawMarker: requestsB.slice(requestsBefore).some((request) => request.includes(MARKER)),
	};
	await terminateChildSession(a, a.sessionId);
	await terminateChildSession(b, b.sessionId);
	return observed;
}

describe("taskflow hook-failure warning with two children on one cached services key", { timeout: TIMEOUT_MS }, () => {
	it("control: a lone child delivers the hook-failure warning to itself", async () => {
		const observed = await runAlone();
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(2);
		expect(observed.aSent).toBe(1);
	});

	it("control: the services cached under the key are the first child's before the second is requested", async () => {
		const cache = new Map<string, CachedServices>();
		const services = await getChildServices(cache, childOptions(true));
		expect(cache.get(buildChildServicesKey(cwd, "", undefined, true))).toBe(services);
		expect(cache.size).toBe(1);
	});

	it("concurrent children: the hook-failure warning from A reaches A and not B", async () => {
		const observed = await runPair("concurrent", true);
		expect(observed.warm).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(2);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 1,
			bSent: 0,
			bSawMarker: false,
		});
		expect(observed.sameBundle).toBe(false);
	});

	it("terminated sibling: the hook-failure warning from A is not appended to the finished B", async () => {
		const observed = await runPair("terminated", true);
		expect(observed.warm).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(2);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bMarkerEntries: observed.bMarkerEntries }).toEqual({
			aSent: 1,
			bSent: 0,
			bMarkerEntries: 0,
		});
		expect(observed.sameBundle).toBe(false);
	});

	it("control without a lease, concurrent: the hook-failure warning from A lands in B", async () => {
		const observed = await runPair("concurrent", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(2);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 0,
			bSent: 1,
			bSawMarker: true,
		});
	});

	it("control without a lease, terminated: the hook-failure warning from A is appended to the finished B", async () => {
		const observed = await runPair("terminated", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(2);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bMarkerEntries: observed.bMarkerEntries }).toEqual({
			aSent: 0,
			bSent: 1,
			bMarkerEntries: 1,
		});
	});
});
