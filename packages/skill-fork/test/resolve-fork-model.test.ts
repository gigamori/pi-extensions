import type { ExecutionProfiles } from "@gigamori/pi-child-session-core";
import { describe, expect, it } from "vitest";
import { resolveForkModel } from "../src/resolve-fork-model.js";

const DECLARED = { id: "declared-model", provider: "test", reasoning: true };
const PROFILE_MODEL = { id: "profile-model", provider: "test", reasoning: true };
const CTX = { id: "ctx-model", provider: "test", reasoning: true } as any;

function registry(models: any[] = [DECLARED, PROFILE_MODEL]) {
	return {
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => models,
	} as any;
}

const PROFILES: ExecutionProfiles = {
	ultra: { candidates: [{ provider: "test", model: "profile-model", thinking: "low" }] },
};

function resolve(over: Partial<Parameters<typeof resolveForkModel>[0]> = {}) {
	return resolveForkModel({
		declaredModels: [],
		declaredEffort: undefined,
		invalidEffort: undefined,
		executionProfiles: PROFILES,
		registry: registry(),
		ctxModel: CTX,
		ctxThinkingLevel: "high",
		...over,
	});
}

describe("fork model precedence", () => {
	it("prefers a declared model over a declared effort", () => {
		const r = resolve({ declaredModels: ["declared-model"], declaredEffort: "ultra" });
		expect(r.model?.id).toBe("declared-model");
		expect(r.source).toBe("model");
		expect(r.warnings).toEqual([]);
	});

	it("inherits the host thinking level for a declared model", () => {
		expect(resolve({ declaredModels: ["declared-model"] }).thinkingLevel).toBe("high");
	});

	it("uses the profile candidate when only an effort is declared", () => {
		const r = resolve({ declaredEffort: "ultra" });
		expect(r.model?.id).toBe("profile-model");
		expect(r.thinkingLevel).toBe("low");
		expect(r.source).toBe("effort");
		expect(r.warnings).toEqual([]);
	});

	it("falls through to the effort when every declared model is unresolvable", () => {
		const r = resolve({ declaredModels: ["gone"], declaredEffort: "ultra" });
		expect(r.model?.id).toBe("profile-model");
		expect(r.source).toBe("effort");
		expect(r.warnings).toEqual([
			"declared model(s) 'gone' did not resolve — resolved via effort 'ultra' to 'profile-model'",
		]);
	});

	it("inherits the host model and thinking level when nothing is declared", () => {
		const r = resolve();
		expect(r.model?.id).toBe("ctx-model");
		expect(r.thinkingLevel).toBe("high");
		expect(r.source).toBe("ctx");
		expect(r.warnings).toEqual([]);
	});

	it("reports child-default with no thinking level when there is no host model either", () => {
		const r = resolve({ ctxModel: undefined });
		expect(r.model).toBeUndefined();
		expect(r.thinkingLevel).toBeUndefined();
		expect(r.source).toBe("child-default");
	});
});

describe("fork model fail-open warnings", () => {
	it("warns and keeps descending when the host configured no such effort", () => {
		const r = resolve({ declaredEffort: "basic" });
		expect(r.model?.id).toBe("ctx-model");
		expect(r.source).toBe("ctx");
		expect(r.warnings).toEqual([
			"effort 'basic' is not configured by this host — falling back to 'ctx-model'",
		]);
	});

	it("warns and keeps descending when no candidate of the effort resolves", () => {
		const r = resolve({ declaredEffort: "ultra", registry: registry([DECLARED]) });
		expect(r.model?.id).toBe("ctx-model");
		expect(r.source).toBe("ctx");
		expect(r.warnings).toHaveLength(1);
		expect(r.warnings[0]).toContain("effort 'ultra'");
		expect(r.warnings[0]).toContain('"test/profile-model" (thinking: low)');
		expect(r.warnings[0]).toContain(
			"Reselect an available model and compatible thinking level for this effort in child session settings.",
		);
		expect(r.warnings[0]).toContain("Falling back to 'ctx-model'.");
	});

	it("keeps the MF4 warning when a declared model list dies with no effort to catch it", () => {
		const r = resolve({ declaredModels: ["gone", "also-gone"] });
		expect(r.source).toBe("ctx");
		expect(r.warnings).toEqual([
			"declared model(s) 'gone, also-gone' did not resolve — falling back to 'ctx-model'",
		]);
	});

	it("stacks both warnings when the model list and the effort are dead", () => {
		const r = resolve({ declaredModels: ["gone"], declaredEffort: "basic" });
		expect(r.warnings).toHaveLength(2);
		expect(r.warnings[0]).toContain("effort 'basic' is not configured");
		expect(r.warnings[1]).toContain("declared model(s) 'gone' did not resolve");
	});
});

describe("fork model inherited host model", () => {
	const warning = "virtual model 'vm/router' cannot be routed in a child session — running on 'test/ctx-model', the last physical model that answered";

	it("reports the replacement when the fork runs on the inherited model", () => {
		const r = resolve({ inheritedModelWarning: warning });
		expect(r.source).toBe("ctx");
		expect(r.warnings).toEqual([warning]);
	});

	it("keeps it after the dead-model warning when a declared model list fails", () => {
		const r = resolve({ declaredModels: ["gone"], inheritedModelWarning: warning });
		expect(r.warnings).toEqual(["declared model(s) 'gone' did not resolve — falling back to 'ctx-model'", warning]);
	});

	it("stays silent when a declared model or an effort supplies the model", () => {
		expect(resolve({ declaredModels: ["declared-model"], inheritedModelWarning: warning }).warnings).toEqual([]);
		expect(resolve({ declaredEffort: "ultra", inheritedModelWarning: warning }).warnings).toEqual([]);
	});

	it("stays silent without a host model", () => {
		expect(resolve({ ctxModel: undefined, inheritedModelWarning: warning }).warnings).toEqual([]);
	});
});

describe("fork model invalid effort", () => {
	it("warns instead of dropping an unusable effort value silently", () => {
		const r = resolve({ invalidEffort: "utlra" });
		expect(r.warnings).toEqual([
			"invalid effort 'utlra' — ignored; expected basic, pro or ultra (the model cascade is used instead)",
		]);
	});

	it("still resolves the rest of the cascade after an invalid effort", () => {
		const r = resolve({ invalidEffort: "utlra", declaredModels: ["declared-model"] });
		expect(r.model?.id).toBe("declared-model");
		expect(r.source).toBe("model");
		expect(r.warnings).toHaveLength(1);
	});
});
