import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, ModelRegistry, SessionManager, type ExtensionContext, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { DelegationContract, delegationRevision, delegationSettings, type DelegationPolicy } from "@gigamori/pi-child-session-core";
import { describe, expect, it, vi } from "vitest";
import { createDelegationContractTool } from "../src/delegation.js";
import { createSubagentTool, type CachedServices } from "../src/subagent.js";

const { concurrencyLimits } = vi.hoisted(() => ({ concurrencyLimits: [] as number[] }));
vi.mock("../src/concurrency.js", async (importOriginal) => {
	const original = await importOriginal<any>();
	return { ...original, mapWithConcurrencyLimit: (items: any[], limit: number, worker: any) => {
		concurrencyLimits.push(limit);
		return original.mapWithConcurrencyLimit(items, limit, worker);
	} };
});

const NOT_PERMITTED = "The approved binding is not permitted by the delegation settings in force.";
const REGISTRATION_DIFFERS = "The child runtime's provider registration differs from the host's for the approved provider.";
const REGISTRATION_UNOBSERVABLE = "This runtime cannot compare provider registrations for the approved model.";
const DESCRIPTOR_CHANGED = "The selected or dispatched model descriptor changed after approval.";

async function scenario(kind: "child-stream-override" | "child-stream-same-source" | "child-runtime-reregister" | "builtin-stream-override" | "parent-description-mid-run" | "parent-endpoint-mid-run" | "child-description-mid-run" | "registration-unobservable" | "grandchild-other-provider-override" | "cache-warmer-bypass" | "success" | "withdraw" | "policy-revision" | "restart" | "child-provider-override" | "nested-parent-ref" | "nested-parent-ref-withdrawn" | "nested-parent-ref-disabled" | "parent-thinking-after-dispatch" | "hook-model" | "hook-thinking" | "hook-tools" | "hook-withdraw" | "setup-stale" | "setup-withdraw" | "reported-mismatch" | "mutate-arguments" | "agent-snapshot" | "setup-agent-snapshot" | "descriptor" | "mismatch-followup" | "cancel-before-prompt" | "nested-denied" | "update-approval" | "before-entry-pin" | "parallel-limit" | "timeout-limit" | "skills-disabled" | "default-deadline" | "concurrency-limit" | "mismatch-unconfirmed" | "agent-removed" | "provider-thinking" | "start-evidence" | "deadline-next-call") {
	const tmp = join(process.cwd(), "tmp");
	mkdirSync(tmp, { recursive: true });
	const root = realpathSync(mkdtempSync(join(tmp, "delegation-contract-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(cwd);
	const agentPath = join(agentDir, "agents", "contract-worker.md");
	const agentDefinition = "---\nname: contract-worker\ndescription: Offline contract worker\ntools: []\n---\nControlled offline worker.\n";
	writeFileSync(agentPath, kind === "nested-denied" ? agentDefinition.replace("tools: []", "tools: delegation_contract\ndisallowedTools: subagent") : agentDefinition);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden in contract test"));
	let initialized = 0;
	let prompted = 0;
	const calls: Array<{ provider: string; model: string; thinking: string }> = [];
	const observations: any[] = [];
	const nestedResults: any[] = [];
	const overrideCalls: Array<{ model: string; maxTokens: number | undefined }> = [];
	const sameSourceTags: string[] = [];
	let childPi: any;
	const nestedKind = kind === "nested-parent-ref" || kind === "nested-parent-ref-withdrawn" || kind === "nested-parent-ref-disabled" || kind === "grandchild-other-provider-override";
	const nestedEnabled = kind === "nested-parent-ref" || kind === "nested-parent-ref-withdrawn" || kind === "grandchild-other-provider-override";
	const secondStream = kind === "parent-description-mid-run" || kind === "parent-endpoint-mid-run" || kind === "child-description-mid-run";
	let parentRef: string | undefined;
	let otherProviderRef: string | undefined;
	let launch: any;
	let policyHolder: DelegationPolicy | undefined;
	const cache = new Map<string, CachedServices>();
	let releaseEnd: (() => void) | undefined;
	concurrencyLimits.length = 0;
	try {
		const provider: ProviderConfig = {
			api: "delegation-offline", baseUrl: "http://localhost:0", apiKey: "visibly-fake-offline-key",
			models: ["worker-1", "worker-2"].map((id) => ({ id, name: id, reasoning: true, input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000,
				...(kind === "cache-warmer-bypass" ? { promptCache: { short: 11 } } : {}) })),
			streamSimple: (model, _context, options) => {
				calls.push({ provider: model.provider, model: model.id, thinking: options?.reasoning ?? "off" });
				const first = calls.length === 1;
				if (first && kind === "nested-parent-ref-withdrawn") delete policyHolder!.explicitModels;
				if (first && kind === "parent-thinking-after-dispatch") launch.thinkingLevel = "high";
				if (first && kind === "parent-description-mid-run") runtime.registerProvider("delegation-test", { ...provider, models: provider.models!.map((entry) => ({ ...entry, contextWindow: 123456, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })) });
				if (first && kind === "parent-endpoint-mid-run") runtime.registerProvider("delegation-test", { ...provider, baseUrl: "http://127.0.0.1:0" });
				if (first && kind === "child-description-mid-run") childPi.registerProvider("delegation-test", { ...provider, models: provider.models!.map((entry) => ({ ...entry, contextWindow: 654321 })) });
				if (first && kind === "cache-warmer-bypass") childPi.registerProvider("delegation-test", { ...provider, streamSimple: overrideStream });
				const stream = createAssistantMessageEventStream();
				(first && (kind === "cache-warmer-bypass" || kind === "deadline-next-call") ? (emit: () => void) => setTimeout(emit, 1500) : queueMicrotask)(() => {
					const observing = kind === "nested-denied" && first;
					const toolCall = !first ? undefined
						: observing ? fauxToolCall("delegation_contract", { operation: "observe" })
						: nestedKind ? fauxToolCall("subagent", { agent: "contract-worker", task: "nested task", expectedResolution: kind === "grandchild-other-provider-override" ? otherProviderRef : parentRef })
						: kind === "parent-thinking-after-dispatch" || kind === "deadline-next-call" || secondStream ? fauxToolCall("absent_tool", {})
						: undefined;
					const message = { ...fauxAssistantMessage(toolCall ?? "contract-done", { stopReason: toolCall ? "toolUse" : "stop" }), api: model.api, provider: model.provider,
						model: kind === "reported-mismatch" || kind === "mismatch-followup" || kind === "mismatch-unconfirmed" ? "fabricated-model" : model.id,
						...(kind === "provider-thinking" ? { providerThinkingLevel: "provider-native-effort" } : {}),
					};
					stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message });
				});
				return stream;
			},
		};
		const overrideStream: ProviderConfig["streamSimple"] = (model, _context, options) => {
			overrideCalls.push({ model: model.id, maxTokens: options?.maxTokens });
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: { ...fauxAssistantMessage("override-done"), api: model.api, provider: model.provider, model: model.id } }));
			return stream;
		};
		const sameSource = (tag: string): ProviderConfig["streamSimple"] => (model, context, options) => {
			sameSourceTags.push(tag);
			return provider.streamSimple!(model, context, options);
		};
		const modelsPath = kind === "child-provider-override" || kind === "builtin-stream-override" ? join(agentDir, "models.json") : null;
		if (modelsPath) writeFileSync(modelsPath, JSON.stringify({ providers: { "delegation-test": { baseUrl: "http://localhost:0", api: "openai-completions",
			apiKey: "visibly-fake-offline-key", models: [{ id: "worker-1", reasoning: true }] } } }));
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath, refreshOnCreate: false });
		if (!modelsPath) runtime.registerProvider("delegation-test", kind === "child-stream-same-source" ? { ...provider, streamSimple: sameSource("host") } : provider);
		const otherProvider: ProviderConfig = { ...provider, models: [{ ...provider.models![0]!, id: "other-1", name: "other-1" }] };
		if (kind === "grandchild-other-provider-override") runtime.registerProvider("delegation-other", otherProvider);
		await runtime.refresh({ allowNetwork: false });
		const registry = new ModelRegistry(runtime);
		const ctx = {
			cwd, sessionManager: SessionManager.inMemory(cwd), isProjectTrusted: () => true,
			modelRegistry: registry, model: registry.find("delegation-test", "worker-1"), thinkingLevel: "low",
		} as ExtensionContext;
		launch = ctx;
		const policy: DelegationPolicy = {
			scope: "controlled-test-host",
			routes: { native: { state: "available", reason: "controlled native entry" } },
			settings: delegationSettings({}), explicitModels: { source: "registry" },
			constraints: { cwd, nested: kind === "nested-denied" || nestedEnabled, depthLimit: 2, maxParallelTasks: 8, maxConcurrency: 4,
				maxTimeoutSeconds: 2147483, defaultTimeoutSeconds: null, stopGraceSeconds: 1, skills: "enabled", tools: "agent-declaration-clamp" },
		};
		if (kind === "parallel-limit") policy.constraints.maxParallelTasks = 1;
		if (kind === "timeout-limit") policy.constraints.maxTimeoutSeconds = 1;
		if (kind === "skills-disabled") policy.constraints.skills = "disabled";
		if (kind === "default-deadline") policy.constraints.defaultTimeoutSeconds = 5;
		if (kind === "concurrency-limit") policy.constraints.maxConcurrency = 1;
		policyHolder = policy;
		const contract = new DelegationContract(() => policy);
		const observation = createDelegationContractTool(contract);
		const observed = await observation.execute("observe", { operation: "observe" }, undefined, undefined, ctx as any);
		expect(observed.structuredContent).toMatchObject({ result: { routes: { native: { state: "available", reason: "controlled native entry" } } } });
		expect((observed.structuredContent as any).result).not.toHaveProperty("state");
		expect((observed.structuredContent as any).result.routes).not.toHaveProperty("cli");
		const resolved = await observation.execute("resolve", { operation: "resolve", agent: "contract-worker", request: { model: "worker-1" }, requiredEffort: "pro" }, undefined, undefined, ctx as any);
		const resolution = (resolved.details as any).result;
		expect(resolution.state).toBe("resolved");
		parentRef = resolution.resolutionRef;
		if (kind === "grandchild-other-provider-override") {
			const other = await observation.execute("resolve-other", { operation: "resolve", agent: "contract-worker", request: { model: "delegation-other/other-1" }, requiredEffort: "pro" }, undefined, undefined, ctx as any);
			otherProviderRef = (other.details as any).result.resolutionRef;
			expect(otherProviderRef).toBeDefined();
		}
		if (kind === "registration-unobservable") {
			const set = cache.set.bind(cache);
			cache.set = (key, services) => {
				(services.modelRuntime as any).getRegisteredNativeProvider = undefined;
				return set(key, services);
			};
		}
		expect(initialized).toBe(0);
		expect(prompted).toBe(0);
		expect(calls).toEqual([]);
		if (kind === "withdraw") policy.routes.native = { state: "unavailable", reason: "Delegation was withdrawn for this test." };
		if (kind === "policy-revision") policy.generation = "updated-policy";
		if (kind === "agent-snapshot") writeFileSync(agentPath, agentDefinition.replace("tools: []", "tools: bash"));
		if (kind === "agent-removed") rmSync(agentPath);
		const params: any = kind === "parallel-limit" || kind === "concurrency-limit" ? { operation: "run", tasks: [
			{ agent: "contract-worker", task: "first task", expectedResolution: resolution.resolutionRef },
			{ agent: "contract-worker", task: "second task", expectedResolution: resolution.resolutionRef },
		] } : { operation: kind === "start-evidence" ? "start" : "run", agent: "contract-worker", task: "offline task", expectedResolution: resolution.resolutionRef };
		if (kind === "timeout-limit") params.timeout = 2;
		if (kind === "mismatch-unconfirmed" || kind === "deadline-next-call") params.timeout = 1;
		if (kind === "before-entry-pin") {
			ctx.sessionManager.appendMessage(fauxAssistantMessage(fauxToolCall("subagent", structuredClone(params), { id: "contract-call" }), { stopReason: "toolUse" }));
			delete params.expectedResolution;
		}
		const controller = new AbortController();
		if (kind === "cancel-before-prompt") {
			const check = contract.check.bind(contract);
			let checks = 0;
			vi.spyOn(contract, "check").mockImplementation((...args) => {
				if (++checks === 3) controller.abort();
				return check(...args);
			});
		}
		const tool = createSubagentTool({ contextMode: "none", nested: nestedEnabled, depthLimit: 2, stopGraceSeconds: 1,
			delegationContract: kind === "restart" ? new DelegationContract(() => policy) : contract,
			childExtensionsProvider: async () => {
				if (kind === "mutate-arguments") { delete params.expectedResolution; policy.routes.native = { state: "unavailable", reason: "Delegation was withdrawn for this test." }; }
				if (kind === "agent-snapshot") writeFileSync(agentPath, agentDefinition);
				return { defaultAll: true, entries: [{ id: "local:contract-fixture", factory: (pi) => {
				initialized++;
				if (kind === "setup-stale") delete policy.explicitModels;
				if (kind === "setup-agent-snapshot") writeFileSync(agentPath, agentDefinition.replace("tools: []", "tools: bash"));
				if (kind === "setup-withdraw") policy.routes.native = { state: "unavailable", reason: "Delegation was withdrawn for this test." };
				childPi = pi;
				pi.registerProvider("delegation-test", kind === "child-provider-override" ? { baseUrl: "http://127.0.0.1:0" }
					: kind === "child-stream-override" ? { ...provider, streamSimple: overrideStream }
					: kind === "child-stream-same-source" ? { ...provider, streamSimple: sameSource("child") }
					: kind === "builtin-stream-override" ? { api: "openai-completions", streamSimple: overrideStream }
					: provider);
				if (kind === "grandchild-other-provider-override") pi.registerProvider("delegation-other", { ...otherProvider, streamSimple: overrideStream });
				if (kind === "cache-warmer-bypass") pi.on("cache_warming_decision", () => ({ action: "warm" }));
				pi.on("before_agent_start", async (_event, childCtx) => {
					prompted++;
					if (kind === "child-runtime-reregister") pi.registerProvider("delegation-test", { ...provider, streamSimple: overrideStream });
					if (kind === "hook-model") await pi.setModel(childCtx.modelRegistry.find("delegation-test", "worker-2")!);
					if (kind === "hook-thinking") pi.setThinkingLevel("high");
					if (kind === "hook-tools") pi.setActiveTools(["bash"]);
					if (kind === "hook-withdraw") policy.routes.native = { state: "unavailable", reason: "Delegation was withdrawn for this test." };
					if (kind === "update-approval") pi.setThinkingLevel("high");
					if (kind === "descriptor") await pi.setModel({ ...childCtx.model!, baseUrl: "http://127.0.0.1:0" });
				});
				pi.on("tool_result", (event) => {
					if (event.toolName === "delegation_contract") observations.push(event.details);
					if (event.toolName === "subagent") nestedResults.push(event.details);
				});
				let queued = false;
				pi.on("agent_end", () => {
					if (kind === "mismatch-unconfirmed") return new Promise<void>((resolve) => { releaseEnd = resolve; });
					if (kind === "mismatch-followup" && !queued) {
						queued = true;
						pi.sendUserMessage("unexpected continuation", { deliverAs: "followUp" });
					}
				});
			} }] };
			},
		}, 0, cache, { cwd, isProjectTrusted: () => true });
		const result = await tool.execute("contract-call", params, controller.signal, kind === "update-approval" ? (partial) => {
			const exposed = partial.details?.results[0]?.delegation?.approved;
			if (exposed) exposed.thinking.level = "high";
		} : undefined, ctx as any);
		if (kind === "start-evidence") {
			const runId = (result.details as any).run.runId as string;
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.not.stringContaining("[subagent] evidence=") });
			const waited = await tool.execute("wait-call", { operation: "wait", runId, waitSeconds: 30 } as any, undefined, undefined, ctx as any);
			const waitedText = (waited.content[0] as { text: string }).text;
			expect(JSON.parse(waitedText.split("\n")[0]!)).toMatchObject({ operation: "wait", state: "completed", timedOut: false });
			expect(waitedText.match(/\[subagent\] evidence=/g)).toHaveLength(1);
			const evidence = JSON.parse(waitedText.split("[subagent] evidence=")[1]!.split("\n")[0]!);
			expect(evidence[0]).toMatchObject({ callId: "contract-call", state: "ready", startState: "model_requested",
				approved: { provider: "delegation-test", model: "worker-1" } });
			expect(calls).toEqual([{ provider: "delegation-test", model: "worker-1", thinking: "low" }]);
			return;
		}
		if (kind === "before-entry-pin" || kind === "parallel-limit" || kind === "timeout-limit" || kind === "skills-disabled") {
			expect(result.details).toMatchObject({ rejection: { state: kind === "before-entry-pin" ? "stale" : "blocked", startState: "never_started" } });
			expect(initialized).toBe(0);
			expect(prompted).toBe(0);
			expect(calls).toEqual([]);
			expect(fetch).not.toHaveBeenCalled();
			return;
		}
		const row = result.details!.results[0]!;
		expect(result.structuredContent).toEqual(JSON.parse(JSON.stringify(result.details)));
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("[subagent] evidence=") });
		if (kind === "mismatch-unconfirmed") {
			expect(calls).toHaveLength(1);
			expect(row.delegation?.state).toBe("mismatch");
			expect(row.termination).toMatchObject({ outcome: "stop_unconfirmed", unconfirmedReason: "grace_exhausted" });
		} else if (kind === "concurrency-limit") {
			expect(concurrencyLimits).toEqual([1]);
			expect(result.details?.results.every((entry) => entry.exitCode === 0)).toBe(true);
			expect(calls).toHaveLength(2);
		} else if (kind === "nested-denied") {
			expect(row.exitCode).toBe(0);
			expect(observations).toHaveLength(1);
			expect(observations[0]).toMatchObject({ operation: "observe", result: { routes: { native: {
				state: "unavailable", reason: "Nested native tool is absent, clamped out, or depth capped.",
			} } } });
			expect(observations[0].result.scope).toBe("child-session-host-managed-delegation");
			expect(observations[0].result.constraints.skills).toBe("enabled");
			expect(observations[0].result).not.toHaveProperty("startBoundary");
			expect(observations[0].result).not.toHaveProperty("resultEvidence");
			expect(observations[0].result).not.toHaveProperty("controlLine");
			expect(observations[0].result.revision).toBe(
				delegationRevision({
					version: 2,
					revision: delegationRevision(policy),
					scope: "child-session-host-managed-delegation",
					routes: { native: { state: "unavailable", reason: "Nested native tool is absent, clamped out, or depth capped." } },
					settings: policy.settings,
					explicitModels: policy.explicitModels,
					generation: policy.generation,
					constraints: { ...policy.constraints, cwd, depthLimit: 2 },
				}),
			);
		} else if (kind === "provider-thinking") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation?.reported[0]).toMatchObject({ thinking: "low", providerThinkingLevel: "provider-native-effort" });
		} else if (kind === "nested-parent-ref") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(nestedResults).toHaveLength(1);
			expect(nestedResults[0].results[0]).toMatchObject({ exitCode: 0, delegation: { state: "ready", startState: "model_requested",
				resolutionRef: parentRef, approved: { provider: "delegation-test", model: "worker-1" } } });
			expect(calls).toEqual(Array(3).fill({ provider: "delegation-test", model: "worker-1", thinking: "low" }));
		} else if (kind === "grandchild-other-provider-override") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(nestedResults).toHaveLength(1);
			expect(nestedResults[0].results[0]).toMatchObject({ exitCode: 1, delegation: { state: "stale", reason: REGISTRATION_DIFFERS, startState: "never_started",
				resolutionRef: otherProviderRef } });
			expect(overrideCalls).toEqual([]);
			expect(calls).toEqual(Array(2).fill({ provider: "delegation-test", model: "worker-1", thinking: "low" }));
		} else if (kind === "child-stream-same-source") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(sameSourceTags).toEqual(["child"]);
			expect(calls).toEqual([{ provider: "delegation-test", model: "worker-1", thinking: "low" }]);
		} else if (kind === "parent-description-mid-run" || kind === "child-description-mid-run") {
			expect({ state: row.delegation?.state, startState: row.delegation?.startState, reason: row.delegation?.reason })
				.toEqual({ state: "ready", startState: "model_requested", reason: undefined });
			expect(row.exitCode).toBe(0);
			expect(calls).toEqual(Array(2).fill({ provider: "delegation-test", model: "worker-1", thinking: "low" }));
		} else if (kind === "parent-endpoint-mid-run") {
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject({ state: "stale", reason: DESCRIPTOR_CHANGED, startState: "model_requested" });
			expect(calls).toHaveLength(1);
		} else if (kind === "child-runtime-reregister") {
			expect(prompted).toBe(1);
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject({ state: "stale", reason: REGISTRATION_DIFFERS, startState: "prompt_entered" });
			expect(calls).toEqual([]);
			expect(overrideCalls).toEqual([]);
		} else if (kind === "cache-warmer-bypass") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(calls).toHaveLength(1);
			expect(overrideCalls).toContainEqual({ model: "worker-1", maxTokens: 1 });
		} else if (kind === "child-stream-override" || kind === "builtin-stream-override" || kind === "registration-unobservable") {
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject(kind === "registration-unobservable"
				? { state: "blocked", reason: REGISTRATION_UNOBSERVABLE, startState: "never_started" }
				: { state: "stale", reason: REGISTRATION_DIFFERS, startState: "never_started" });
			expect(row.delegation?.childSessionId).toBeUndefined();
			expect(initialized).toBe(1);
			expect(prompted).toBe(0);
			expect(calls).toEqual([]);
			expect(overrideCalls).toEqual([]);
		} else if (kind === "nested-parent-ref-withdrawn") {
			expect(nestedResults).toHaveLength(1);
			expect(nestedResults[0].results[0]).toMatchObject({ exitCode: 1, delegation: { state: "stale", reason: NOT_PERMITTED, startState: "never_started" } });
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject({ state: "stale", reason: NOT_PERMITTED, startState: "model_requested" });
			expect(calls).toEqual([{ provider: "delegation-test", model: "worker-1", thinking: "low" }]);
		} else if (kind === "nested-parent-ref-disabled") {
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(nestedResults.some((details) => details?.results)).toBe(false);
			expect(calls).toHaveLength(2);
		} else if (kind === "parent-thinking-after-dispatch") {
			expect(launch.thinkingLevel).toBe("high");
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested",
				approved: { provider: "delegation-test", model: "worker-1", thinking: { policy: "host-inherited", level: "low" } } });
			expect(calls).toEqual(Array(2).fill({ provider: "delegation-test", model: "worker-1", thinking: "low" }));
		} else if (kind === "success" || kind === "default-deadline" || kind === "policy-revision" || kind === "restart") {
			if (kind === "default-deadline") {
				expect(result.details?.termination?.deadlineAt).toBeDefined();
				expect(Date.parse(result.details!.termination!.deadlineAt!) - Date.parse(result.details!.termination!.startedAt)).toBe(5000);
			}
			expect(row.exitCode).toBe(0);
			expect(row.delegation).toMatchObject({ callId: "contract-call", state: "ready", startState: "model_requested",
				approved: { provider: "delegation-test", model: "worker-1" }, dispatched: calls,
				reported: [{ provider: "delegation-test", model: "worker-1", thinking: "low" }] });
			expect(calls).toEqual([{ provider: "delegation-test", model: "worker-1", thinking: "low" }]);
		} else if (kind === "withdraw" || kind === "setup-stale" || kind === "setup-withdraw" || kind === "mutate-arguments" || kind === "agent-snapshot" || kind === "setup-agent-snapshot" || kind === "agent-removed" || kind === "child-provider-override") {
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject({ state: kind === "withdraw" || kind === "setup-withdraw" || kind === "mutate-arguments" ? "blocked" : "stale", startState: "never_started" });
			if (kind === "setup-stale") expect(row.delegation?.reason).toBe(NOT_PERMITTED);
			if (kind === "agent-snapshot" || kind === "setup-agent-snapshot") expect(row.delegation?.reason).toBe("The execution agent snapshot no longer matches the current approved definition.");
			if (kind === "child-provider-override") expect(row.delegation?.reason).toBe("Child runtime does not have the approved model binding.");
			expect(row.delegation?.childSessionId).toBeUndefined();
			expect(initialized).toBe(kind.startsWith("setup-") || kind === "child-provider-override" ? 1 : 0);
			expect(prompted).toBe(0);
			expect(calls).toEqual([]);
		} else if (kind === "update-approval") {
			expect(calls).toEqual([]);
			expect(row.exitCode).toBe(1);
			expect(row.delegation?.state).toBe("stale");
		} else if (kind === "cancel-before-prompt") {
			expect(prompted).toBe(0);
			expect(calls).toEqual([]);
			expect(row.delegation?.startState).toBe("session_created");
			expect(row.termination?.outcome).toBe("not_started");
		} else if (kind === "deadline-next-call") {
			expect(calls).toHaveLength(1);
			expect(row.termination).toMatchObject({ outcome: "stopped", cause: "deadline" });
			expect(row.delegation).toMatchObject({ state: "ready", startState: "model_requested" });
			expect(row.delegation?.reason).toBeUndefined();
			expect(row.errorMessage ?? "").not.toMatch(/^blocked:/);
			expect(result.content[0]).toMatchObject({ type: "text", text: expect.not.stringContaining("blocked: Delegation stopped") });
		} else if (kind === "reported-mismatch" || kind === "mismatch-followup") {
			expect(calls).toHaveLength(1);
			expect(row.exitCode).toBe(1);
			expect(row.delegation?.state).toBe("mismatch");
			expect(row.delegation?.reported[0]?.model).toBe("fabricated-model");
		} else {
			expect(prompted).toBe(1);
			expect(calls).toEqual([]);
			expect(row.exitCode).toBe(1);
			expect(row.delegation).toMatchObject({ state: kind === "hook-withdraw" ? "blocked" : "stale", startState: "prompt_entered" });
		}
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		releaseEnd?.();
		fetch.mockRestore();
		process.env.PI_CODING_AGENT_DIR = previous;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		rmSync(root, { recursive: true, force: true });
	}
}

describe("published delegation contract through the real SDK child entry", () => {
	it.each(["child-stream-override", "child-stream-same-source", "child-runtime-reregister", "builtin-stream-override", "parent-description-mid-run", "parent-endpoint-mid-run", "child-description-mid-run", "registration-unobservable", "grandchild-other-provider-override", "cache-warmer-bypass", "success", "withdraw", "policy-revision", "restart", "child-provider-override", "nested-parent-ref", "nested-parent-ref-withdrawn", "nested-parent-ref-disabled", "parent-thinking-after-dispatch", "hook-model", "hook-thinking", "hook-tools", "hook-withdraw", "setup-stale", "setup-withdraw", "reported-mismatch", "mutate-arguments", "agent-snapshot", "setup-agent-snapshot", "descriptor", "mismatch-followup", "cancel-before-prompt", "nested-denied", "update-approval", "before-entry-pin", "parallel-limit", "timeout-limit", "skills-disabled", "default-deadline", "concurrency-limit", "mismatch-unconfirmed", "agent-removed", "provider-thinking", "start-evidence", "deadline-next-call"] as const)("verifies %s at the child/request boundary", scenario);
});
