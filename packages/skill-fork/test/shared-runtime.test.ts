import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";
import type { CachedServices } from "@gigamori/pi-child-session-core";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createSkillForkExtension } from "../src/skill-fork.js";

const { buildChildServicesKey, getChildServices, getChildServicesEventBus, terminateChildSession } =
	await vi.importActual<typeof import("@gigamori/pi-child-session-core")>("@gigamori/pi-child-session-core");

const state = vi.hoisted(() => ({ filePath: "" }));

vi.mock("../src/skill-fork-registry.js", () => ({
	ForkableSkillRegistry: class {
		getByName(name: string) {
			return name === "worker" ? fixtureEntry() : undefined;
		}
		getByPath() {
			return undefined;
		}
	},
}));

function fixtureEntry() {
	return {
		name: "worker",
		filePath: state.filePath,
		skillDir: state.filePath.replace(/[\\/][^\\/]*$/, ""),
		scope: "user",
		declaration: {},
	};
}

vi.mock("@gigamori/pi-child-session-core", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getChildServices: async () => {
		throw new Error("fork stub: no child is built");
	},
}));

const TIMEOUT_MS = 30_000;
const CUSTOM_TYPE = "skill-fork-result";
const MARKER = "fork stub: no child is built";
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
	aSent: number;
	bSent: number;
	bMarkerEntries: number;
	bSawMarker: boolean;
	bModelCallsAfterTrigger: number;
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
	root = realpathSync(mkdtempSync(join(tmpdir(), "skill-fork-shared-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	state.filePath = join(cwd, "SKILL.md");
	writeFileSync(state.filePath, "---\nname: worker\ndescription: a forkable skill\ncontext: fork\n---\nDo the work.\n");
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
		extensionFactories: [createSkillForkExtension({ childExtensions: { entries: [], defaultAll: false } })],
		...(lease ? { lease: true } : {}),
	};
}

async function openSession(services: CachedServices, faux: Faux): Promise<AgentSession> {
	services.modelRuntime.registerNativeProvider(faux.provider);
	const created = await createAgentSessionFromServices({
		services,
		model: faux.getModel(),
		sessionManager: SessionManager.inMemory(cwd),
	});
	return created.session;
}

function plainScript(requests: string[], count: number): FauxResponseStep[] {
	return Array.from({ length: count }, () => recorded(requests, fauxAssistantMessage("plain-reply")));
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
		...plainScript(requests, 3),
	];
}

function sentCount(spy: MockInstance): number {
	return spy.mock.calls.filter((call) => {
		const message = call[0] as { customType?: string };
		const options = call[1] as { triggerTurn?: boolean } | undefined;
		return message.customType === CUSTOM_TYPE && options?.triggerTurn === true;
	}).length;
}

function markerEntries(session: AgentSession): number {
	const entries = session.sessionManager.getEntries();
	return entries.filter(
		(entry) => entry.type === "custom_message" && (entry as { customType?: string }).customType === CUSTOM_TYPE,
	).length;
}

async function runAlone(): Promise<{ aSent: number }> {
	const cache = new Map<string, CachedServices>();
	const fauxA = makeFaux("a");
	const services = await getChildServices(cache, childOptions(false));
	const a = await openSession(services, fauxA);
	const sendA = vi.spyOn(a, "sendCustomMessage");
	const before = sentCount(sendA);
	fauxA.setResponses(plainScript([], 3));
	await a.prompt("/skill:worker");
	await a.waitForIdle();
	await terminateChildSession(a, a.sessionId);
	return { aSent: sentCount(sendA) - before };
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
	const b = await openSession(servicesB, fauxB);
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
	const modelCallsBefore = fauxB.state.callCount;
	fauxA.setResponses(plainScript([], 3));
	await a.prompt("/skill:worker");
	if (arm === "concurrent") {
		gate.open();
		await running;
	}
	await a.waitForIdle();
	await b.waitForIdle();
	const observed: Observed = {
		warm,
		sameBundle: servicesA === servicesB,
		aSent: sentCount(sendA) - beforeA,
		bSent: sentCount(sendB) - beforeB,
		bMarkerEntries: markerEntries(b),
		bSawMarker: requestsB.slice(requestsBefore).some((request) => request.includes(MARKER)),
		bModelCallsAfterTrigger: fauxB.state.callCount - modelCallsBefore,
	};
	await terminateChildSession(a, a.sessionId);
	await terminateChildSession(b, b.sessionId);
	return observed;
}

describe("skill-fork result with two children on one cached services key", { timeout: TIMEOUT_MS }, () => {
	it("control: a lone child delivers the fork result to itself with a turn trigger", async () => {
		const observed = await runAlone();
		expect(observed.aSent).toBe(1);
	});

	it("control: the services cached under the key are the first child's real bundle", async () => {
		const cache = new Map<string, CachedServices>();
		const services = await getChildServices(cache, childOptions(true));
		expect(cache.get(buildChildServicesKey(cwd, "", undefined, true))).toBe(services);
		expect(cache.size).toBe(1);
		expect(services.resourceLoader).toBeDefined();
		expect(getChildServicesEventBus(services)).toBeDefined();
	});

	it("concurrent children: the fork result from A reaches A and not B", async () => {
		const observed = await runPair("concurrent", true);
		expect(observed.warm).toBe(true);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 1,
			bSent: 0,
			bSawMarker: false,
		});
		expect(observed.sameBundle).toBe(false);
	});

	it("terminated sibling: the fork result from A neither reaches nor restarts the finished B", async () => {
		const observed = await runPair("terminated", true);
		expect(observed.warm).toBe(true);
		expect({
			aSent: observed.aSent,
			bSent: observed.bSent,
			bMarkerEntries: observed.bMarkerEntries,
			bModelCallsAfterTrigger: observed.bModelCallsAfterTrigger,
		}).toEqual({ aSent: 1, bSent: 0, bMarkerEntries: 0, bModelCallsAfterTrigger: 0 });
		expect(observed.sameBundle).toBe(false);
	});

	it("control without a lease, concurrent: the fork result from A lands in B", async () => {
		const observed = await runPair("concurrent", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect({ aSent: observed.aSent, bSent: observed.bSent, bSawMarker: observed.bSawMarker }).toEqual({
			aSent: 0,
			bSent: 1,
			bSawMarker: true,
		});
	});

	it("control without a lease, terminated: the fork result from A lands in the finished B and starts a run there", async () => {
		const observed = await runPair("terminated", false);
		expect(observed.warm).toBe(true);
		expect(observed.sameBundle).toBe(true);
		expect({
			aSent: observed.aSent,
			bSent: observed.bSent,
			bMarkerEntries: observed.bMarkerEntries,
			bModelCallsAfterTrigger: observed.bModelCallsAfterTrigger,
		}).toEqual({ aSent: 0, bSent: 1, bMarkerEntries: 1, bModelCallsAfterTrigger: 1 });
	});
});
