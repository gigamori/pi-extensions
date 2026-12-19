import { describe, expect, it } from "vitest";
import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { DELEGATION_MODEL_FIELDS, DelegationContract, delegationEndpoint, delegationRevision, delegationSettings, type DelegationEnvironment, type DelegationModelFields, type DelegationPolicy } from "../src/delegation.js";
import type { ProviderRegistrationSource } from "../src/provider-registration.js";

const models = ["claude-sonnet-4-5", "claude-sonnet-4-6", "unique-v1", "different-a", "different-b"].map((id) => ({
	id, provider: "test", api: "test", name: id, reasoning: true, thinkingLevels: ["off", "low", "high"],
})) as unknown as Model<any>[];
function setup() {
	const policy: DelegationPolicy = {
		scope: "test-host",
		routes: { native: { state: "available", reason: "test entry" } },
		settings: delegationSettings({ pro: { candidates: [{ provider: "test", model: "unique-v1", thinking: "high" }] } }),
		explicitModels: { source: "registry" },
		constraints: { cwd: "/path/to/workspace", nested: false, depthLimit: 2, maxParallelTasks: 8, maxConcurrency: 4,
			maxTimeoutSeconds: 2147483, defaultTimeoutSeconds: null, stopGraceSeconds: 30, skills: "enabled", tools: "agent-declaration-clamp" },
	};
	const catalog = [...models];
	const env: DelegationEnvironment = {
		sessionId: "parent", cwd: "/path/to/workspace", projectTrusted: true, thinkingLevel: "low",
		registry: { getAvailable: () => catalog, find: (provider, id) => catalog.find((model) => model.provider === provider && model.id === id) },
		isVirtual: () => false,
	};
	return { policy, env, catalog, contract: new DelegationContract(() => policy) };
}

describe("delegation v2 read-only resolution and launch references", () => {
	it.each([
		["unique-v1", "exact", "unique-v1"],
		["unique-", "prefix", "unique-v1"],
		["sonnet", "alias", "claude-sonnet-4-6"],
		["claude-sonnet-", "series", "claude-sonnet-4-6"],
	])("resolves %s without a child/service/auth operation", (model, grounds, expected) => {
		const { contract, env } = setup();
		const resolution = contract.resolve(env, { model }, "pro");
		expect(resolution.state).toBe("resolved");
		expect(resolution.grounds).toBe(grounds);
		expect(resolution.binding?.model).toBe(expected);
		expect(resolution.discovery).toEqual({ childStarted: false, network: false, authRefresh: false, extensionsLoaded: false, catalog: "host-snapshot" });
		expect(contract.check(env, resolution.resolutionRef!).state).toBe("ready");
	});
	it("reports policy observation failures as an unavailable native route and settings as unobservable", () => {
		const { env } = setup();
		const contract = new DelegationContract(() => { throw new Error("unreadable host configuration"); });
		const observed = contract.observe(env);
		expect(observed).toMatchObject({
			routes: { native: { state: "unavailable", reason: "Delegation policy could not be observed." } },
			settings: { pro: { state: "unobservable" } }, constraints: null,
		});
		expect(observed).not.toHaveProperty("state");
		expect(observed.routes).not.toHaveProperty("cli");
		expect(observed).not.toHaveProperty("startBoundary");
		expect(observed).not.toHaveProperty("resultEvidence");
		expect(observed).not.toHaveProperty("controlLine");
		expect(contract.resolve(env, { model: "unique-v1" }, "pro")).toMatchObject({
			state: "blocked", reason: "Delegation policy could not be observed.",
		});
		expect(contract.check(env, "unknown-reference").state).toBe("blocked");
	});
	it("observes policy without publishing presentation fields, hashing revision from the policy alone", () => {
		const { contract, env, policy } = setup();
		const observed = contract.observe(env);
		expect(observed).not.toHaveProperty("startBoundary");
		expect(observed).not.toHaveProperty("resultEvidence");
		expect(observed).not.toHaveProperty("controlLine");
		expect(observed.revision).toBe(delegationRevision(policy));
	});
	it("prefers an exact literal alias name and rejects a blank request", () => {
		const { env, catalog, contract } = setup();
		catalog.push({ ...catalog[0]!, id: "sonnet" });
		expect(contract.resolve(env, { model: "sonnet" }, "pro")).toMatchObject({ grounds: "exact", binding: { model: "sonnet" } });
		expect(contract.resolve(env, { model: " " }, "pro").state).toBe("invalid");
	});
	it("reports only the exact-id tier when a slash id also names a provider composite", () => {
		const { env, catalog, contract } = setup();
		catalog.push({ ...catalog[2]!, provider: "another", id: "test/unique-v1" });
		const result = contract.resolve(env, { model: "test/unique-v1" }, "pro");
		expect(result.binding).toMatchObject({ provider: "another", model: "test/unique-v1" });
		expect(result.candidates).toEqual([{ provider: "another", model: "test/unique-v1" }]);
	});
	it.each([
		["unique-v1", "unique-v10"],
		["sonnet", "claude-sonnet-4-6"],
	])("does not expand authorization entry %s into %s", (authorized, requested) => {
		const { contract, env, policy, catalog } = setup();
		policy.explicitModels = { source: "list", models: [{ provider: "test", model: authorized }] };
		const index = catalog.findIndex((model) => model.id === authorized);
		if (index >= 0) catalog.splice(index, 1);
		if (!catalog.some((model) => model.id === requested)) catalog.push({ ...catalog[0]!, id: requested });
		const result = contract.resolve(env, { model: requested }, "pro");
		expect(result.state).toBe("unavailable");
		expect(result.resolutionRef).toBeUndefined();
	});
	it("resolves request prefixes only within exact available authorization entries", () => {
		const { contract, env, policy } = setup();
		policy.explicitModels = { source: "list", models: [{ provider: "test", model: "unique-v1" }] };
		const result = contract.resolve(env, { model: "unique-" }, "pro");
		expect(result).toMatchObject({ state: "resolved", binding: { provider: "test", model: "unique-v1" } });
		expect(contract.check(env, result.resolutionRef!).state).toBe("ready");
	});
	it("does not issue a reference for an initially unavailable authorized catalog model", () => {
		const { contract, env, policy } = setup();
		policy.explicitModels = { source: "list", models: [{ provider: "test", model: "unique-v1" }] };
		env.registry.getAvailable = () => [];
		const result = contract.resolve(env, { model: "unique-v1" }, "pro");
		expect(result.state).toBe("unavailable");
		expect(result.resolutionRef).toBeUndefined();
	});
	it("returns ambiguity and never issues a reference for unrelated candidates", () => {
		const { contract, env } = setup();
		const result = contract.resolve(env, { model: "different-" }, "pro");
		expect(result.state).toBe("ambiguous");
		expect(result.candidates.map((candidate) => candidate.model)).toEqual(["different-a", "different-b"]);
		expect(result.resolutionRef).toBeUndefined();
	});
	it("blocks resolution on an unavailable native route and quotes the host reason verbatim", () => {
		const { contract, env, policy } = setup();
		policy.routes.native = { state: "unavailable", reason: "pi.subagent.enabled is off." };
		expect(contract.observe(env).routes.native).toEqual({ state: "unavailable", reason: "pi.subagent.enabled is off." });
		const result = contract.resolve(env, { model: "unique-v1" }, "basic");
		expect(result).toMatchObject({ state: "blocked", reason: "pi.subagent.enabled is off." });
		expect(result.resolutionRef).toBeUndefined();
	});
	it("distinguishes withdrawal from staleness, without mutating a returned approval", () => {
		const { contract, env, policy } = setup();
		const result = contract.resolve(env, { model: "unique-v1" }, "pro");
		result.binding!.model = "tampered";
		expect(contract.check(env, result.resolutionRef!)).toMatchObject({ state: "ready", binding: { model: "unique-v1" } });
		delete policy.explicitModels;
		expect(contract.check(env, result.resolutionRef!).state).toBe("stale");
		policy.routes.native = { state: "unavailable", reason: "The current session has no callable native subagent tool." };
		expect(contract.check(env, result.resolutionRef!)).toEqual({
			state: "blocked", reason: "The current session has no callable native subagent tool.",
		});
	});
	it("keeps model requests separate from task classification and configured effort selection", () => {
		const { contract, env } = setup();
		expect(contract.resolve(env, { model: "unique-v1", effort: "pro" }, "pro").state).toBe("invalid");
		const result = contract.resolve(env, { effort: "pro" }, "ultra");
		expect(result.binding?.thinking).toEqual({ policy: "fixed", level: "high" });
		expect(result.requiredEffort).toBe("ultra");
	});
	it.each(["absent", "unset", "invalid", "unobservable"] as const)("preserves the %s setting state", (state) => {
		const { contract, env, policy } = setup();
		policy.settings.pro = { state };
		expect(contract.observe(env).settings.pro.state).toBe(state);
		expect(contract.resolve(env, { effort: "pro" }, "pro").state).toBe("invalid");
	});
});

const R1 = "Resolution reference is not in a format this host accepts; resolve again.";
const R2 = "The approved model is no longer available in the host catalog.";
const R3 = "The approved model changed between a harness reference and a physical model.";
const R4 = "The approved model no longer supports the approved thinking level.";
const R5 = "The host thinking level changed; a host-inherited binding must be resolved again.";
const R6 = "The approved binding is not permitted by the delegation settings in force.";
const R7 = "Selection arguments differ from the approved request.";
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
function forge(provider: string, model: string, level: string, policy: string, granularity: string) {
	return `dref1:${encodeURIComponent(provider)}/${encodeURIComponent(model)}@${level};${policy};${granularity}`;
}
function stale(reason: string) {
	return { state: "stale", reason };
}
function enumerationFixture(channel: boolean) {
	const catalog = [
		{ provider: "p1", id: "claude-sonnet-4-5" },
		{ provider: "p1", id: "claude-sonnet-4-6" },
		{ provider: "p2", id: "other-1" },
		{ provider: "p2", id: "virtual-1" },
	].map(({ provider, id }) => ({ id, provider, api: "test", name: id, reasoning: true })) as unknown as Model<any>[];
	const policy: DelegationPolicy = {
		scope: "test-host",
		routes: { native: { state: "available", reason: "test entry" } },
		settings: delegationSettings({
			basic: { candidates: [{ provider: "p1", model: "sonnet", thinking: "inherit" }] },
			pro: { candidates: [{ model: "other-", thinking: "high" }, { model: "claude-sonnet-4-5", thinking: "low" }] },
			ultra: { candidates: [{ model: "virtual-1", thinking: "inherit" }, { model: "virtual-", thinking: "high" }] },
		}),
		explicitModels: { source: "list", models: [{ provider: "p2", model: "other-1" }, { model: "claude-sonnet-4-6" }] },
		constraints: setup().policy.constraints,
	};
	if (!channel) delete policy.explicitModels;
	const env: DelegationEnvironment = {
		sessionId: "parent", cwd: "/path/to/workspace", projectTrusted: true, thinkingLevel: "medium",
		registry: { getAvailable: () => catalog, find: (provider, id) => catalog.find((model) => model.provider === provider && model.id === id) },
		isVirtual: (model) => model.id === "virtual-1",
	};
	return { catalog, env, contract: new DelegationContract(() => policy) };
}
function granularityFor(model: Model<any>) {
	return model.id === "virtual-1" ? "harness-ref" : "provider-model";
}
function readyReferences({ catalog, env, contract }: ReturnType<typeof enumerationFixture>) {
	const ready: string[] = [];
	for (const model of catalog)
		for (const level of LEVELS)
			for (const thinking of ["fixed", "host-inherited"])
				for (const granularity of ["provider-model", "harness-ref"]) {
					const ref = forge(model.provider, model.id, level, thinking, granularity);
					const checked = contract.check(env, ref);
					if (checked.state === "ready") ready.push(ref);
					else expect([R2, R3, R4, R5, R6]).toContain(checked.reason);
				}
	return ready.sort();
}

describe("deterministic binding references", () => {
	it("issues the same reference from separate contract instances and accepts it across them", () => {
		const { env, policy } = setup();
		const first = new DelegationContract(() => policy);
		const second = new DelegationContract(() => policy);
		const a = first.resolve(env, { model: "unique-v1" }, "pro");
		const b = second.resolve(env, { model: "unique-v1" }, "pro");
		expect(a.resolutionRef).toBe(b.resolutionRef);
		expect(second.check(env, a.resolutionRef!)).toMatchObject({ state: "ready", binding: a.binding });
	});
	it("round-trips provider and model ids with reserved and non-ASCII characters", () => {
		const { contract, env, catalog } = setup();
		const provider = "pro/v@x;y:z%";
		const id = "모델/a@b;c:d%e";
		catalog.push({ ...catalog[0]!, provider, id });
		const result = contract.resolve(env, { model: id }, "pro");
		expect(result.resolutionRef).toBe(forge(provider, id, "low", "host-inherited", "provider-model"));
		expect(contract.check(env, result.resolutionRef!)).toMatchObject({
			state: "ready", binding: { provider, model: id, granularity: "provider-model", thinking: { policy: "host-inherited", level: "low" } },
		});
	});
	it.each([
		["lower-case escape", forge("pro/v", "unique-v1", "low", "host-inherited", "provider-model").replace("%2F", "%2f")],
		["escape of an unreserved character", "dref1:test/%75nique-v1@low;host-inherited;provider-model"],
		["malformed escape", "dref1:test/unique%zz@low;host-inherited;provider-model"],
		["truncated escape", "dref1:test/unique%E0%A4%A@low;host-inherited;provider-model"],
		["former random reference", "3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
		["unknown version prefix", "dref2:test/unique-v1@low;host-inherited;provider-model"],
		["unknown thinking level", "dref1:test/unique-v1@ultra;host-inherited;provider-model"],
		["empty string", ""],
	])("rejects a reference with %s as an unrecognised format", (_label, reference) => {
		const { contract, env, catalog } = setup();
		catalog.push({ ...catalog[0]!, provider: "pro/v", id: "unique-v1" });
		expect(contract.check(env, reference)).toEqual(stale(R1));
	});
	it("reports an id that cannot be encoded as unavailable instead of throwing", () => {
		const { contract, env, catalog } = setup();
		catalog.push({ ...catalog[0]!, id: "lone\uD800" });
		const result = contract.resolve(env, { model: "lone\uD800" }, "pro");
		expect(result.state).toBe("unavailable");
		expect(result.resolutionRef).toBeUndefined();
		expect(result.binding).toBeUndefined();
	});
	it("stays ready when the policy generation, constraints or an unrelated tier change", () => {
		const { contract, env, policy } = setup();
		const explicit = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		const effort = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		policy.generation = "changed";
		policy.constraints = { ...policy.constraints, maxConcurrency: 1, cwd: "/path/to/elsewhere" };
		policy.settings.basic = { state: "configured", candidates: { candidates: [{ model: "different-a", thinking: "off" }] } };
		expect(contract.check(env, explicit).state).toBe("ready");
		expect(contract.check(env, effort).state).toBe("ready");
	});
	it("stays ready when the session, cwd or project trust change", () => {
		const { contract, env } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		expect(contract.check({ ...env, sessionId: "another-parent" }, ref).state).toBe("ready");
		expect(contract.check({ ...env, cwd: "/path/to/another" }, ref).state).toBe("ready");
		expect(contract.check({ ...env, projectTrusted: false }, ref).state).toBe("ready");
	});
	it("stays ready when only the context window or cost of the approved model change", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		catalog[2] = { ...catalog[2]!, contextWindow: 999, cost: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0 } };
		expect(contract.check(env, ref).state).toBe("ready");
	});
	it("reports each loss of availability, granularity or thinking support with its own reason", () => {
		const missing = setup();
		const missingRef = missing.contract.resolve(missing.env, { model: "unique-v1" }, "pro").resolutionRef!;
		missing.catalog.splice(2, 1);
		expect(missing.contract.check(missing.env, missingRef)).toEqual(stale(R2));
		const hidden = setup();
		const hiddenRef = hidden.contract.resolve(hidden.env, { model: "unique-v1" }, "pro").resolutionRef!;
		hidden.env.registry.getAvailable = () => hidden.catalog.filter((model) => model.id !== "unique-v1");
		expect(hidden.contract.check(hidden.env, hiddenRef)).toEqual(stale(R2));
		const virtual = setup();
		const virtualRef = virtual.contract.resolve(virtual.env, { model: "unique-v1" }, "pro").resolutionRef!;
		virtual.env.isVirtual = () => true;
		expect(virtual.contract.check(virtual.env, virtualRef)).toEqual(stale(R3));
		const unsupported = setup();
		const unsupportedRef = unsupported.contract.resolve(unsupported.env, { effort: "pro" }, "pro").resolutionRef!;
		unsupported.catalog[2] = { ...unsupported.catalog[2]!, thinkingLevelMap: { high: null } };
		expect(unsupported.contract.check(unsupported.env, unsupportedRef)).toEqual(stale(R4));
		const inherited = setup();
		const inheritedRef = inherited.contract.resolve(inherited.env, { model: "unique-v1" }, "pro").resolutionRef!;
		expect(inherited.contract.check({ ...inherited.env, thinkingLevel: "high" }, inheritedRef)).toEqual(stale(R5));
		const fixed = setup();
		const fixedRef = fixed.contract.resolve(fixed.env, { effort: "pro" }, "pro").resolutionRef!;
		expect(fixed.contract.check({ ...fixed.env, thinkingLevel: "off" }, fixedRef).state).toBe("ready");
	});
	it("reports a binding withdrawn from the list channel, from an effort tier without the channel, or from the explicit channel as not permitted", () => {
		const list = setup();
		list.policy.explicitModels = { source: "list", models: [{ provider: "test", model: "unique-v1" }] };
		const listRef = list.contract.resolve(list.env, { model: "unique-v1" }, "pro").resolutionRef!;
		list.policy.explicitModels = { source: "list", models: [{ provider: "test", model: "different-a" }] };
		expect(list.contract.check(list.env, listRef)).toEqual(stale(R6));
		const tier = setup();
		delete tier.policy.explicitModels;
		const tierRef = tier.contract.resolve(tier.env, { effort: "pro" }, "pro").resolutionRef!;
		tier.policy.settings.pro = { state: "configured", candidates: { candidates: [{ model: "different-a", thinking: "high" }] } };
		expect(tier.contract.check(tier.env, tierRef)).toEqual(stale(R6));
		const channel = setup();
		const channelRef = channel.contract.resolve(channel.env, { model: "unique-v1" }, "pro").resolutionRef!;
		delete channel.policy.explicitModels;
		expect(channel.contract.check(channel.env, channelRef)).toEqual(stale(R6));
	});
	it("keeps a fixed tier binding ready after its tier is replaced while the channel covers the model", () => {
		const { contract, env, policy } = setup();
		const ref = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		policy.settings.pro = { state: "configured", candidates: { candidates: [{ model: "different-a", thinking: "high" }] } };
		expect(contract.check(env, ref).state).toBe("ready");
	});
	it("stays ready when tier candidates are reordered", () => {
		const { contract, env, policy } = setup();
		policy.settings.pro = { state: "configured", candidates: { candidates: [
			{ model: "unique-v1", thinking: "high" }, { model: "different-a", thinking: "low" },
		] } };
		const ref = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		policy.settings.pro.candidates!.candidates.reverse();
		expect(contract.resolve(env, { effort: "pro" }, "pro").binding?.model).toBe("different-a");
		expect(contract.check(env, ref).state).toBe("ready");
	});
	it("stays ready when a newer version joins the family an alias candidate names", () => {
		const { contract, env, policy, catalog } = setup();
		delete policy.explicitModels;
		policy.settings.basic = { state: "configured", candidates: { candidates: [{ provider: "test", model: "sonnet", thinking: "inherit" }] } };
		const ref = contract.resolve(env, { effort: "basic" }, "pro").resolutionRef!;
		catalog.push({ ...catalog[0]!, id: "claude-sonnet-4-7" });
		expect(contract.resolve(env, { effort: "basic" }, "pro").binding?.model).toBe("claude-sonnet-4-7");
		expect(contract.check(env, ref).state).toBe("ready");
	});
	it("stays ready when another provider makes a provider-less alias candidate ambiguous", () => {
		const { contract, env, policy, catalog } = setup();
		delete policy.explicitModels;
		policy.settings.basic = { state: "configured", candidates: { candidates: [{ model: "sonnet", thinking: "inherit" }] } };
		const ref = contract.resolve(env, { effort: "basic" }, "pro").resolutionRef!;
		catalog.push({ ...catalog[0]!, provider: "another", id: "claude-sonnet-4-6" });
		expect(contract.resolve(env, { effort: "basic" }, "pro").state).toBe("ambiguous");
		expect(contract.check(env, ref).state).toBe("ready");
	});
	it("admits forged references only for bindings the settings in force permit", () => {
		const listed = setup();
		listed.policy.explicitModels = { source: "list", models: [{ provider: "test", model: "unique-v1" }] };
		expect(listed.contract.check(listed.env, forge("test", "different-a", "low", "host-inherited", "provider-model"))).toEqual(stale(R6));
		const { contract, env, policy } = setup();
		expect(contract.check(env, forge("test", "not-in-registry", "low", "host-inherited", "provider-model"))).toEqual(stale(R2));
		expect(contract.check(env, forge("test", "unique-v1", "high", "host-inherited", "provider-model"))).toEqual(stale(R5));
		const handmade = forge("test", "unique-v1", "low", "host-inherited", "provider-model");
		expect(contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef).toBe(handmade);
		expect(new DelegationContract(() => policy).check(env, handmade).state).toBe("ready");
		const explicitOnly = setup();
		explicitOnly.policy.settings = delegationSettings({});
		expect(explicitOnly.contract.check(explicitOnly.env, forge("test", "unique-v1", "low", "fixed", "provider-model")).state).toBe("ready");
		const tierOnly = setup();
		delete tierOnly.policy.explicitModels;
		expect(tierOnly.contract.check(tierOnly.env, forge("test", "unique-v1", "low", "fixed", "provider-model"))).toEqual(stale(R6));
		expect(tierOnly.contract.check(tierOnly.env, forge("test", "unique-v1", "high", "fixed", "provider-model")).state).toBe("ready");
		const neither = setup();
		neither.policy.settings = delegationSettings({});
		delete neither.policy.explicitModels;
		expect(neither.contract.check(neither.env, forge("test", "unique-v1", "low", "fixed", "provider-model"))).toEqual(stale(R6));
	});
	it("checks selection arguments against the approved binding", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		expect(contract.check(env, ref, { selection: { model: "unique-v1" } }).state).toBe("ready");
		expect(contract.check(env, ref, { selection: { model: "test/unique-v1" } }).state).toBe("ready");
		expect(contract.check(env, ref, { selection: { model: "different-a" } })).toEqual(stale(R7));
		expect(contract.check(env, ref, { selection: { effort: "pro" } })).toEqual(stale(R7));
		expect(contract.check(env, ref, { selection: { model: "unique-v1", effort: "pro" } })).toEqual(stale(R7));
		const effortRef = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		expect(contract.check(env, effortRef, { selection: { effort: "pro" } }).state).toBe("ready");
		const sonnet = contract.resolve(env, { model: "sonnet" }, "pro");
		expect(sonnet.binding?.model).toBe("claude-sonnet-4-6");
		catalog.push({ ...catalog[0]!, id: "claude-sonnet-4-7" });
		expect(contract.check(env, sonnet.resolutionRef!, { selection: { model: "sonnet" } }).state).toBe("ready");
	});
	it("blocks on an unavailable route before parsing the reference", () => {
		const { contract, env, policy } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		policy.routes.native = { state: "unavailable", reason: "pi.subagent.enabled is off." };
		expect(contract.check(env, ref)).toEqual({ state: "blocked", reason: "pi.subagent.enabled is off." });
		expect(contract.check(env, "not-a-reference")).toEqual({ state: "blocked", reason: "pi.subagent.enabled is off." });
	});
	it("verifies a child model by id, granularity, thinking support and descriptor separately", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		const checked = contract.check(env, ref);
		if (checked.state !== "ready") throw new Error(checked.reason);
		const model = catalog[2]!;
		const providers = { host: unregistered, child: unregistered };
		expect(contract.checkChild(ref, model, false, checked.descriptor, providers)).toBe(true);
		const other = catalog[3]!;
		expect(contract.checkChild(ref, other, false, delegationEndpoint(other), providers)).toBe(false);
		expect(contract.checkChild(ref, model, true, checked.descriptor, providers)).toBe(false);
		const unsupported = { ...model, thinkingLevelMap: { low: null } } as Model<any>;
		expect(contract.checkChild(ref, unsupported, false, delegationEndpoint(unsupported), providers)).toBe(false);
		expect(contract.checkChild(ref, model, false, "another-descriptor", providers)).toBe(false);
	});
	it("admits the bindings the settings name plus every supported fixed level of a model the channel or a candidate covers", () => {
		const fixture = enumerationFixture(true);
		const { catalog, env, contract } = fixture;
		const requests = [
			...(["basic", "pro", "ultra"] as const).map((effort) => ({ effort })),
			...catalog.flatMap((model) => [model.id, `${model.provider}/${model.id}`]).map((model) => ({ model })),
			...["sonnet", "claude-sonnet-", "claude-", "other-", "virtual-", "p1/", "p2/"].map((model) => ({ model })),
		];
		const resolved = requests.map((request) => contract.resolve(env, request, "pro")).filter((result) => result.state === "resolved");
		expect(resolved.length).toBe(13);
		for (const result of resolved) expect(contract.check(env, result.resolutionRef!).state).toBe("ready");
		const named = [
			forge("p1", "claude-sonnet-4-5", "medium", "host-inherited", "provider-model"),
			forge("p1", "claude-sonnet-4-6", "medium", "host-inherited", "provider-model"),
			forge("p2", "other-1", "medium", "host-inherited", "provider-model"),
			forge("p2", "virtual-1", "medium", "host-inherited", "harness-ref"),
			forge("p2", "other-1", "high", "fixed", "provider-model"),
			forge("p1", "claude-sonnet-4-5", "low", "fixed", "provider-model"),
			forge("p2", "virtual-1", "high", "fixed", "harness-ref"),
		];
		const fixedAtSupportedLevels = (ids: string[]) =>
			catalog
				.filter((model) => ids.includes(model.id))
				.flatMap((model) => getSupportedThinkingLevels(model).map((level) => forge(model.provider, model.id, level, "fixed", granularityFor(model))));
		const channelModels = ["other-1", "claude-sonnet-4-6"];
		const candidateModels = ["claude-sonnet-4-5", "claude-sonnet-4-6", "other-1", "virtual-1"];
		const expected = [...new Set([...named, ...fixedAtSupportedLevels(channelModels), ...fixedAtSupportedLevels(candidateModels)])].sort();
		const ready = readyReferences(fixture);
		expect(ready).toEqual(expected);
		const thinkingResolved = requests
			.flatMap((request) => LEVELS.map((thinking) => contract.resolve(env, { ...request, thinking }, "pro")))
			.filter((result) => result.state === "resolved");
		expect(thinkingResolved.length).toBeGreaterThan(0);
		for (const result of thinkingResolved) expect(ready).toContain(result.resolutionRef);
	});
	it("admits only the bindings the effort settings name while the channel is absent", () => {
		const fixture = enumerationFixture(false);
		const { env, contract } = fixture;
		const resolved = (["basic", "pro", "ultra"] as const)
			.map((effort) => contract.resolve(env, { effort }, "pro"))
			.filter((result) => result.state === "resolved");
		expect(resolved.length).toBe(3);
		for (const result of resolved) expect(contract.check(env, result.resolutionRef!).state).toBe("ready");
		expect(readyReferences(fixture)).toEqual([
			forge("p1", "claude-sonnet-4-5", "medium", "host-inherited", "provider-model"),
			forge("p1", "claude-sonnet-4-6", "medium", "host-inherited", "provider-model"),
			forge("p2", "virtual-1", "medium", "host-inherited", "harness-ref"),
			forge("p2", "other-1", "high", "fixed", "provider-model"),
			forge("p1", "claude-sonnet-4-5", "low", "fixed", "provider-model"),
			forge("p2", "virtual-1", "high", "fixed", "harness-ref"),
		].sort());
	});
	it("skips the host thinking comparison after dispatch but keeps withdrawal from settings", () => {
		const { contract, env, policy } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		const changed = { ...env, thinkingLevel: "high" as const };
		expect(contract.check(changed, ref, { dispatched: false })).toEqual(stale(R5));
		expect(contract.check(changed, ref, { dispatched: true })).toMatchObject({
			state: "ready", binding: { thinking: { policy: "host-inherited", level: "low" } },
		});
		policy.explicitModels = { source: "list", models: [{ provider: "test", model: "different-a" }] };
		expect(contract.check(changed, ref, { dispatched: true })).toEqual(stale(R6));
	});
});

describe("thinking requests relayed through the explicit model channel", () => {
	it("fixes the requested level for a model request instead of inheriting the parent level", () => {
		const { contract, env } = setup();
		const result = contract.resolve(env, { model: "unique-v1", thinking: "high" }, "pro");
		expect(result).toMatchObject({ state: "resolved", binding: { model: "unique-v1", thinking: { policy: "fixed", level: "high" } } });
		expect(result.resolutionRef).toBe(forge("test", "unique-v1", "high", "fixed", "provider-model"));
		expect(contract.resolve(env, { model: "unique-v1" }, "pro").binding?.thinking).toEqual({ policy: "host-inherited", level: "low" });
	});
	it("replaces the candidate level with the requested level for an effort request", () => {
		const { contract, env } = setup();
		expect(contract.resolve(env, { effort: "pro", thinking: "low" }, "pro").binding).toMatchObject({
			model: "unique-v1", thinking: { policy: "fixed", level: "low" },
		});
		expect(contract.resolve(env, { effort: "pro" }, "pro").binding?.thinking).toEqual({ policy: "fixed", level: "high" });
	});
	it("skips effort candidates without the requested level and reports exhaustion as unavailable", () => {
		const { contract, env, policy, catalog } = setup();
		catalog[2] = { ...catalog[2]!, thinkingLevelMap: { xhigh: "xhigh" } };
		policy.settings.pro = { state: "configured", candidates: { candidates: [
			{ provider: "test", model: "different-a", thinking: "high" }, { provider: "test", model: "unique-v1", thinking: "low" },
		] } };
		expect(contract.resolve(env, { effort: "pro", thinking: "xhigh" }, "pro").binding).toMatchObject({
			model: "unique-v1", thinking: { policy: "fixed", level: "xhigh" },
		});
		const exhausted = contract.resolve(env, { effort: "pro", thinking: "max" }, "pro");
		expect(exhausted.state).toBe("unavailable");
		expect(exhausted.reason).toContain("effort 'pro'");
		expect(exhausted.reason).toContain("requested thinking level 'max'");
		expect(exhausted.reason).toContain("Set request.thinking to a supported level or omit it to use the saved setting.");
		expect(exhausted.reason).not.toContain("Reselect");
		expect(exhausted.resolutionRef).toBeUndefined();
		expect(contract.resolve(env, { effort: "pro" }, "pro").binding).toMatchObject({
			model: "different-a", thinking: { policy: "fixed", level: "high" },
		});
	});
	it.each(["missing-model", "unique-v1"])("still advises fixing unusable saved settings for %s even with a call override", (model) => {
		const { contract, env, policy } = setup();
		policy.settings.pro = { state: "configured", candidates: { candidates: [
			{ provider: "test", model, thinking: "max" },
		] } };
		const result = contract.resolve(env, { effort: "pro", thinking: "max" }, "pro");
		expect(result.state).toBe("unavailable");
		expect(result.reason).toContain(`"test/${model}" (thinking: max)`);
		expect(result.reason).toContain("Reselect an available model and compatible thinking level for this effort in child session settings.");
		expect(result.reason).not.toContain("omit it to use the saved setting");
		expect(result.resolutionRef).toBeUndefined();
	});
	it("reports a level the model does not support as unavailable instead of clamping it", () => {
		const { contract, env } = setup();
		const result = contract.resolve(env, { model: "unique-v1", thinking: "xhigh" }, "pro");
		expect(result).toMatchObject({ state: "unavailable", reason: "The model does not support the required thinking level." });
		expect(result.binding).toBeUndefined();
		expect(result.resolutionRef).toBeUndefined();
	});
	it.each(["inherit", "ultra", "High", 3])("rejects the thinking value %s as invalid", (thinking) => {
		const { contract, env } = setup();
		expect(contract.resolve(env, { model: "unique-v1", thinking: thinking as never }, "pro").state).toBe("invalid");
		expect(contract.resolve(env, { effort: "pro", thinking: thinking as never }, "pro").state).toBe("invalid");
	});
	it("blocks a thinking request while the explicit model channel is not configured", () => {
		const { contract, env, policy } = setup();
		delete policy.explicitModels;
		const reason = "Explicit model channel is not configured; a thinking request is relayed only through it.";
		expect(contract.resolve(env, { effort: "pro", thinking: "high" }, "pro")).toMatchObject({ state: "blocked", reason });
		expect(contract.resolve(env, { model: "unique-v1", thinking: "high" }, "pro")).toMatchObject({ state: "blocked", reason });
		expect(contract.resolve(env, { effort: "pro" }, "pro").state).toBe("resolved");
	});
	it("publishes the accepted request fields outside the policy revision", () => {
		const { contract, env, policy } = setup();
		const observed = contract.observe(env);
		expect(observed.requestFields).toEqual(["model", "effort", "thinking"]);
		expect(observed.revision).toBe(delegationRevision(policy));
		const unobservable = new DelegationContract(() => { throw new Error("unreadable host configuration"); });
		expect(unobservable.observe(env).requestFields).toEqual(["model", "effort", "thinking"]);
	});
	it("keeps a reference resolved from a thinking request ready until the channel is removed", () => {
		const { contract, env, policy } = setup();
		const ref = contract.resolve(env, { model: "unique-v1", thinking: "medium" }, "pro").resolutionRef!;
		expect(contract.check(env, ref)).toMatchObject({ state: "ready", binding: { thinking: { policy: "fixed", level: "medium" } } });
		expect(contract.check({ ...env, thinkingLevel: "off" }, ref).state).toBe("ready");
		expect(contract.resolve(env, { effort: "pro", thinking: "medium" }, "pro").resolutionRef).toBe(ref);
		delete policy.explicitModels;
		expect(contract.check(env, ref)).toEqual(stale(R6));
	});
	it("reports selection arguments alongside a reference resolved from a thinking request as differing", () => {
		const { contract, env } = setup();
		const ref = contract.resolve(env, { model: "unique-v1", thinking: "medium" }, "pro").resolutionRef!;
		expect(contract.check(env, ref).state).toBe("ready");
		expect(contract.check(env, ref, { selection: { model: "unique-v1" } })).toEqual(stale(R7));
		expect(contract.check(env, ref, { selection: { effort: "pro" } })).toEqual(stale(R7));
	});
	it("keeps a fixed tier binding ready after the tier thinking changes, until the channel is removed", () => {
		const { contract, env, policy } = setup();
		const ref = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		policy.settings.pro.candidates!.candidates[0]!.thinking = "low";
		expect(contract.check(env, ref).state).toBe("ready");
		delete policy.explicitModels;
		expect(contract.check(env, ref)).toEqual(stale(R6));
	});
	it("withdraws a fixed binding outside the list channel once no effort candidate resolves to its model", () => {
		const { contract, env, policy } = setup();
		policy.explicitModels = { source: "list", models: [{ provider: "test", model: "different-a" }] };
		const ref = contract.resolve(env, { effort: "pro" }, "pro").resolutionRef!;
		policy.settings.pro.candidates!.candidates[0]!.thinking = "low";
		expect(contract.check(env, ref).state).toBe("ready");
		policy.settings.pro = { state: "configured", candidates: { candidates: [{ provider: "test", model: "different-a", thinking: "high" }] } };
		expect(contract.check(env, ref)).toEqual(stale(R6));
	});
});

const unregistered: ProviderRegistrationSource = {
	getRegisteredProviderConfig: () => undefined,
	getRegisteredNativeProvider: () => undefined,
};
function registeredWith(streamSimple: unknown): ProviderRegistrationSource {
	return {
		getRegisteredProviderConfig: (id: string) => (id === "test" ? { api: "test", streamSimple } : undefined),
		getRegisteredNativeProvider: () => undefined,
	};
}
function hostStream() {
	return "host";
}
function childStream() {
	return "child";
}
const fullModel = {
	id: "full", name: "Full", api: "openai-completions", provider: "test", baseUrl: "http://full.invalid",
	input: ["text"], inputLimits: { maxRequestBytes: 10 }, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
	headers: { "x-route": "a" }, type: "chat", reasoning: true, thinkingLevelMap: { high: "high" },
	promptCache: { short: 300 }, contextWindow: 1000, maxTokens: 100, samplingParams: { temperature: 0.5 },
	samplingParamsByThinkingLevel: { high: { temperature: 1 } }, compat: { openRouterRouting: { only: ["a"] } },
	rank: 1, label: "full",
} as unknown as Model<any>;

describe("endpoint descriptor and child verification", () => {
	it.each([
		["name", "Renamed"],
		["cost", { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 }],
		["contextWindow", 999999],
		["maxTokens", 1],
		["input", ["text", "image"]],
		["inputLimits", { maxRequestBytes: 20 }],
		["promptCache", { short: 1 }],
		["samplingParams", { temperature: 0.1 }],
		["samplingParamsByThinkingLevel", { high: { temperature: 0.2 } }],
		["rank", 2],
		["label", "cache copy"],
	])("keeps the endpoint descriptor when only %s changes", (field, value) => {
		expect(delegationEndpoint({ ...fullModel, [field]: value } as Model<any>)).toBe(delegationEndpoint(fullModel));
	});
	it.each([
		["id", "other"],
		["provider", "other"],
		["api", "anthropic-messages"],
		["baseUrl", "http://other.invalid"],
		["headers", { "x-route": "b" }],
		["compat", { openRouterRouting: { only: ["b"] } }],
		["type", "image"],
		["reasoning", false],
		["thinkingLevelMap", { high: "max" }],
		["unclassifiedField", "present"],
	])("changes the endpoint descriptor when %s changes", (field, value) => {
		expect(delegationEndpoint({ ...fullModel, [field]: value } as Model<any>)).not.toBe(delegationEndpoint(fullModel));
	});
	it("classifies every Model field, so a table without one is a type error", () => {
		const { name: _name, ...withoutName } = DELEGATION_MODEL_FIELDS;
		// @ts-expect-error
		const incomplete: DelegationModelFields = withoutName;
		expect(Object.keys(incomplete)).not.toContain("name");
		expect(Object.keys(DELEGATION_MODEL_FIELDS).sort()).toEqual([
			"api", "baseUrl", "compat", "contextWindow", "cost", "headers", "id", "input", "inputLimits", "label", "maxTokens",
			"name", "promptCache", "provider", "rank", "reasoning", "samplingParams", "samplingParamsByThinkingLevel",
			"thinkingLevelMap", "type",
		]);
	});
	it("returns the endpoint descriptor from a ready check", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		expect(contract.check(env, ref)).toMatchObject({ state: "ready", descriptor: delegationEndpoint(catalog[2]!) });
	});
	it("reports binding, endpoint, provider registration and unobservable causes separately", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		const checked = contract.check(env, ref);
		if (checked.state !== "ready") throw new Error(checked.reason);
		const model = catalog[2]!;
		const aligned = { host: registeredWith(hostStream), child: registeredWith(hostStream) };
		expect(contract.verifyChild(ref, model, false, checked.descriptor, aligned)).toEqual({ ok: true });
		expect(contract.verifyChild(ref, catalog[3]!, false, checked.descriptor, aligned)).toEqual({ ok: false, cause: "binding" });
		expect(contract.verifyChild(ref, model, false, "another-descriptor", aligned)).toEqual({ ok: false, cause: "endpoint" });
		expect(contract.verifyChild(ref, model, false, checked.descriptor, { host: registeredWith(hostStream), child: registeredWith(childStream) })).toEqual({ ok: false, cause: "provider-registration" });
		expect(contract.verifyChild(ref, model, false, checked.descriptor, { host: registeredWith(hostStream) })).toEqual({ ok: false, cause: "unobservable" });
		expect(contract.verifyChild(ref, model, false, checked.descriptor, { host: registeredWith(hostStream), child: {} })).toEqual({ ok: false, cause: "unobservable" });
	});
	it("rejects the four-argument checkChild call whatever the registrations", () => {
		const { contract, env, catalog } = setup();
		const ref = contract.resolve(env, { model: "unique-v1" }, "pro").resolutionRef!;
		const checked = contract.check(env, ref);
		if (checked.state !== "ready") throw new Error(checked.reason);
		const model = catalog[2]!;
		const legacy = contract.checkChild as (reference: string, model: Model<any>, virtual: boolean, descriptor: string) => boolean;
		expect(legacy.call(contract, ref, model, false, checked.descriptor)).toBe(false);
		expect(contract.checkChild(ref, model, false, checked.descriptor, { host: registeredWith(hostStream), child: registeredWith(hostStream) })).toBe(true);
		expect(contract.checkChild(ref, model, false, checked.descriptor, { host: registeredWith(hostStream), child: registeredWith(childStream) })).toBe(false);
	});
});
