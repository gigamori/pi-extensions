import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	buildChildServicesKey,
	type CachedServices,
	getChildServices,
	terminateChildSession,
} from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createLlmWiki } from "./index.js";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const { EventEmitter } = await import("node:events");
	return {
		...actual,
		spawn: (command: string, ...rest: unknown[]) => {
			if (command !== "uv") return (actual.spawn as (...args: unknown[]) => unknown)(command, ...rest);
			const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
			proc.stdout = new EventEmitter();
			proc.stderr = new EventEmitter();
			proc.stdin = { write: () => {}, end: () => {} };
			proc.kill = () => true;
			process.nextTick(() => proc.emit("error", new Error("spawn uv ENOENT")));
			return proc;
		},
	};
});

const TIMEOUT_MS = 30_000;
const CUSTOM_TYPE = "llm-wiki-exec-bridge-error";
const MARKER = "Wiki integration disabled for this session";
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
	root = realpathSync(mkdtempSync(join(tmpdir(), "llm-wiki-shared-")));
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
		extensionFactories: [createLlmWiki({ agentDir })],
		...(lease ? { lease: true } : {}),
	};
}

async function openSession(services: CachedServices, faux: Faux, tools?: string[]): Promise<AgentSession> {
	services.modelRuntime.registerNativeProvider(faux.provider);
	const created = await createAgentSessionFromServices({
		services,
		model: faux.getModel(),
		sessionManager: SessionManager.inMemory(cwd),
		...(tools ? { tools } : {}),
	});
	return created.session;
}

function recorded(requests: string[], reply: ReturnType<typeof fauxAssistantMessage>): FauxResponseStep {
	return (context) => {
		requests.push(JSON.stringify(context.messages));
		return reply;
	};
}

function plainScript(requests: string[], count: number): FauxResponseStep[] {
	return Array.from({ length: count }, () => recorded(requests, fauxAssistantMessage("plain-reply")));
}

function heldScript(requests: string[], gate: Gate): FauxResponseStep[] {
	return [
		async (context) => {
			requests.push(JSON.stringify(context.messages));
			gate.enter();
			await gate.opened;
			return fauxAssistantMessage("b-first");
		},
		...plainScript(requests, 3),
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
	const a = await openSession(services, fauxA);
	const sendA = vi.spyOn(a, "sendCustomMessage");
	const before = sentCount(sendA);
	fauxA.setResponses(plainScript([], 3));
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
	const a = await openSession(servicesA, fauxA);
	const warm = cache.get(key) === servicesA;
	const servicesB = await getChildServices(cache, options);
	const b = await openSession(servicesB, fauxB, ["read"]);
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
		fauxB.setResponses(plainScript(requestsB, 4));
		await b.prompt("finish");
		expect((globalThis as Record<symbol, unknown>)[CLEANUP_HUB]).toBeUndefined();
		await terminateChildSession(b, b.sessionId);
		expect(b.isStreaming).toBe(false);
	}

	const beforeA = sentCount(sendA);
	const beforeB = sentCount(sendB);
	const requestsBefore = requestsB.length;
	fauxA.setResponses(plainScript([], 3));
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

describe("llm-wiki exec-bridge warning with two children on one cached services key", { timeout: TIMEOUT_MS }, () => {
	it("control: a lone child delivers the exec-bridge warning to itself", async () => {
		const observed = await runAlone();
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(1);
		expect(observed.aSent).toBe(1);
	});

	it("control: the services cached under the key are the first child's before the second is requested", async () => {
		const cache = new Map<string, CachedServices>();
		const services = await getChildServices(cache, childOptions(true));
		expect(cache.get(buildChildServicesKey(cwd, "", undefined, true))).toBe(services);
		expect(cache.size).toBe(1);
	});

	it("concurrent children: the exec-bridge warning from A reaches A and not B", async () => {
		const observed = await runPair("concurrent", true);
		expect(observed.warm).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(1);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 1,
			bSent: 0,
			bSawMarker: false,
		});
		expect(observed.sameBundle).toBe(false);
	});

	it("terminated sibling: the exec-bridge warning from A is not appended to the finished B", async () => {
		const observed = await runPair("terminated", true);
		expect(observed.warm).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(1);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bMarkerEntries: observed.bMarkerEntries }).toEqual({
			aSent: 1,
			bSent: 0,
			bMarkerEntries: 0,
		});
		expect(observed.sameBundle).toBe(false);
	});

	it("control without a lease, concurrent: the exec-bridge warning from A lands in B", async () => {
		const observed = await runPair("concurrent", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(1);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 0,
			bSent: 1,
			bSawMarker: true,
		});
	});

	it("control without a lease, terminated: the exec-bridge warning from A is appended to the finished B", async () => {
		const observed = await runPair("terminated", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect(observed.aModelCalls).toBeGreaterThanOrEqual(1);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bMarkerEntries: observed.bMarkerEntries }).toEqual({
			aSent: 0,
			bSent: 1,
			bMarkerEntries: 1,
		});
	});
});
