import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSession,
	createAgentSessionFromServices,
	createAgentSessionServices,
	type ExtensionAPI,
	type ExtensionError,
	type ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDecisionModelsExtension, type DecisionModelsConfig } from "../src/index.js";

const SERVER = "local-decider";
const MODEL = "dec-model";
const FIRST_URL = "http://127.0.0.1:9";
const SECOND_URL = "http://127.0.0.1:10";

interface Tab {
	session: AgentSession;
	registry: () => ModelRegistry;
}

let dir: string;
let runtime: ModelRuntime;
let previousAgentDir: string | undefined;
let errors: ExtensionError[];
let tabs: AgentSession[];
let configured: DecisionModelsConfig;

const configOf = (url: string, models: string[] = [MODEL]): DecisionModelsConfig => ({
	servers: [{ name: SERVER, url, models }],
	roles: {},
});

const NONE: DecisionModelsConfig = { servers: [], roles: {} };

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "decision-models-lifetime-"));
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: join(dir, "models.json"),
		modelsStorePath: join(dir, "models-store.json"),
		allowModelNetwork: false,
	});
	errors = [];
	tabs = [];
	configured = configOf(FIRST_URL);
});

afterEach(() => {
	for (const session of tabs) session.dispose();
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(dir, { recursive: true, force: true });
	expect(errors).toEqual([]);
});

const openTab = async (
	options: {
		config?: () => DecisionModelsConfig;
		factory?: typeof createDecisionModelsExtension;
		bind?: boolean;
	} = {},
): Promise<Tab> => {
	let registry: ModelRegistry | undefined;
	const extension = (options.factory ?? createDecisionModelsExtension)({
		config: options.config ?? (() => configured),
		agentDir: dir,
		log: () => {},
	});
	const recorder = (pi: ExtensionAPI) => {
		pi.on("session_start", (_event, ctx) => {
			registry = ctx.modelRegistry;
		});
	};
	const services = await createAgentSessionServices({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		settingsManager: SettingsManager.inMemory(),
		resourceLoaderOptions: {
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [extension, recorder],
		},
	});
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: SessionManager.inMemory(dir),
	});
	tabs.push(session);
	if (options.bind !== false) await session.bindExtensions({ onError: (error) => errors.push(error) });
	return {
		session,
		registry: () => {
			if (!registry) throw new Error("the session did not start");
			return registry;
		},
	};
};

const close = async (tab: Tab) => {
	await tab.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	tab.session.dispose();
};

const startAgain = (tab: Tab) => tab.session.extensionRunner.emit({ type: "session_start", reason: "startup" });

const modelUrl = (tab: Tab, model: string = MODEL) =>
	tab.registry().findOfType("classifier", SERVER, model)?.baseUrl;

describe("decision server provider across sessions on one runtime", () => {
	it("keeps the model in the other session when one of two sessions closes", async () => {
		const first = await openTab();
		const second = await openTab();
		expect(first.registry()).not.toBe(second.registry());
		expect(modelUrl(first)).toBe(`${FIRST_URL}/v1`);
		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);

		await close(first);

		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);
	});

	it("removes the provider when the last session closes", async () => {
		const first = await openTab();
		const second = await openTab();
		expect(modelUrl(first)).toBeDefined();
		expect(modelUrl(second)).toBeDefined();

		await close(first);
		await close(second);

		expect(modelUrl(second)).toBeUndefined();
	});

	it("keeps the model in the other session while one session reloads", async () => {
		const first = await openTab();
		const second = await openTab();
		expect(modelUrl(first)).toBeDefined();
		expect(modelUrl(second)).toBeDefined();

		let during: string | undefined;
		await second.session.reload({
			beforeSessionStart: () => {
				during = modelUrl(first);
			},
		});

		expect(during).toBe(`${FIRST_URL}/v1`);
		expect(modelUrl(first)).toBe(`${FIRST_URL}/v1`);
		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);
	});

	it("keeps a server dropped from the configuration until every session that lists it reloads", async () => {
		const first = await openTab();
		const second = await openTab();
		expect(modelUrl(first)).toBeDefined();
		expect(modelUrl(second)).toBeDefined();

		configured = NONE;
		await first.session.reload();
		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);

		await second.session.reload();
		expect(modelUrl(first)).toBeUndefined();
		expect(modelUrl(second)).toBeUndefined();
	});

	it("keeps the newest definition when the session that registered it closes first", async () => {
		const first = await openTab({ config: () => configOf(FIRST_URL) });
		expect(modelUrl(first)).toBe(`${FIRST_URL}/v1`);
		const second = await openTab({ config: () => configOf(SECOND_URL, [MODEL, "extra-model"]) });
		expect(modelUrl(first)).toBe(`${SECOND_URL}/v1`);
		expect(modelUrl(second, "extra-model")).toBe(`${SECOND_URL}/v1`);

		await close(second);
		expect(modelUrl(first)).toBe(`${SECOND_URL}/v1`);
		expect(modelUrl(first, "extra-model")).toBe(`${SECOND_URL}/v1`);

		await close(first);
		expect(modelUrl(first)).toBeUndefined();
	});

	it("drops the hold of a session disposed without session_shutdown at the next session start", async () => {
		const first = await openTab();
		expect(modelUrl(first)).toBeDefined();

		first.session.dispose();
		const second = await openTab({ config: () => NONE });

		expect(modelUrl(second)).toBeUndefined();
	});

	it("is not affected by a session that was never bound", async () => {
		const first = await openTab();
		expect(modelUrl(first)).toBeDefined();

		const unbound = await openTab({ bind: false });
		unbound.session.dispose();

		expect(modelUrl(first)).toBe(`${FIRST_URL}/v1`);
	});

	it("uses a server moved to models.json and drops the old registration with its last holder", async () => {
		const first = await openTab();
		const second = await openTab();
		expect(modelUrl(first)).toBe(`${FIRST_URL}/v1`);
		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);

		writeFileSync(
			join(dir, "models.json"),
			JSON.stringify({
				providers: {
					[SERVER]: {
						baseUrl: `${SECOND_URL}/v1`,
						apiKey: "local",
						models: [{ type: "classifier", id: MODEL, api: "typesafe-system-one", contextWindow: 8192 }],
					},
				},
			}),
		);
		await first.session.reload();

		await vi.waitFor(() => {
			expect(modelUrl(first)).toBe(`${SECOND_URL}/v1`);
			expect(modelUrl(second)).toBe(`${SECOND_URL}/v1`);
		});

		await close(second);
		expect(first.registry().getRegisteredNativeProvider(SERVER)).toBeUndefined();
		expect(modelUrl(first)).toBe(`${SECOND_URL}/v1`);
	});

	it("shares the holds between two loaded copies of the package", async () => {
		vi.resetModules();
		const copy = await import("../src/index.js");
		expect(copy.createDecisionModelsExtension).not.toBe(createDecisionModelsExtension);

		const first = await openTab();
		const second = await openTab({ factory: copy.createDecisionModelsExtension });
		expect(modelUrl(first)).toBeDefined();
		expect(modelUrl(second)).toBeDefined();

		await close(first);
		expect(modelUrl(second)).toBe(`${FIRST_URL}/v1`);

		await close(second);
		expect(modelUrl(second)).toBeUndefined();
	});

	it("gives up the earlier hold when session_start runs again", async () => {
		const first = await openTab();
		expect(modelUrl(first)).toBeDefined();

		await startAgain(first);
		expect(modelUrl(first)).toBeDefined();

		configured = NONE;
		await startAgain(first);
		expect(modelUrl(first)).toBeUndefined();
	});
});
