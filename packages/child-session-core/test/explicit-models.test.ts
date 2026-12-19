import { describe, expect, it } from "vitest";
import {
	buildExplicitModelPalette,
	formatExplicitModelError,
	resolveExplicitModel,
	type ExplicitModelChannel,
} from "../src/models.js";

function fakeModel(id: string, provider: string) {
	return { id, provider, api: undefined } as any;
}

function fakeRegistry(models: any[]) {
	return {
		getAvailable: () => models,
		find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
	} as any;
}

describe("resolveExplicitModel — tier 1: exact id", () => {
	it("resolves a slash-included id verbatim and keeps its own provider", () => {
		const palette = [fakeModel("openai/gpt-oss-120b", "groq")];
		const result = resolveExplicitModel("openai/gpt-oss-120b", palette);
		expect(result.status).toBe("resolved");
		expect(result.status === "resolved" && result.model.id).toBe("openai/gpt-oss-120b");
		expect(result.status === "resolved" && result.model.provider).toBe("groq");
	});

	it("reports an id registered by two providers as ambiguous with provider-qualified candidates", () => {
		const palette = [fakeModel("gemini-3-flash", "google"), fakeModel("gemini-3-flash", "vertex")];
		const result = resolveExplicitModel("gemini-3-flash", palette);
		expect(result.status).toBe("ambiguous");
		expect(
			result.status === "ambiguous" && result.candidates,
			"the same id on two providers never resolves silently; the caller must list both so the model can disambiguate",
		).toEqual([
			{ provider: "google", id: "gemini-3-flash" },
			{ provider: "vertex", id: "gemini-3-flash" },
		]);
	});
});

describe("resolveExplicitModel — tier 2: composite provider/id key", () => {
	it("resolves a full provider/id composite that qualifies a slash-included id", () => {
		const palette = [fakeModel("openai/gpt-oss-120b", "groq")];
		const result = resolveExplicitModel("groq/openai/gpt-oss-120b", palette);
		expect(result.status === "resolved" && result.model.id).toBe("openai/gpt-oss-120b");
	});

	it("prefers the exact composite key over the composite-prefix candidate set", () => {
		const palette = [fakeModel("gpt-4o", "openai"), fakeModel("gpt-4o-mini", "openai")];
		const result = resolveExplicitModel("openai/gpt-4o", palette);
		expect(
			result.status === "resolved" && result.model.id,
			"the exact composite must win even though it is also a prefix of other candidates",
		).toBe("gpt-4o");
	});

	it("falls back to pure-id prefix when no composite key matches, so a partial slash-included id still resolves", () => {
		const palette = [fakeModel("openai/gpt-oss-120b", "groq")];
		const result = resolveExplicitModel("openai/gpt-oss", palette);
		expect(result.status === "resolved" && result.model.id).toBe("openai/gpt-oss-120b");
	});
});

describe("resolveExplicitModel — family rule on multi-candidate sets", () => {
	const dated = [fakeModel("claude-haiku-4-5", "anthropic"), fakeModel("claude-haiku-4-5-20251001", "anthropic")];

	it("resolves a dated-snapshot match by the latest version inside the family", () => {
		const result = resolveExplicitModel("claude-haiku", dated);
		expect(
			result.status === "resolved" && result.model.id,
			"remainders '' and '-20251001' are version-like, so pickLatestByVersion decides and the dated snapshot wins",
		).toBe("claude-haiku-4-5-20251001");
	});

	it("breaks a bracketed-variant family tie by the shorter id", () => {
		const palette = [fakeModel("claude-opus-4-8", "anthropic"), fakeModel("claude-opus-4-8[1m]", "anthropic")];
		const result = resolveExplicitModel("claude-opus", palette);
		expect(result.status === "resolved" && result.model.id).toBe("claude-opus-4-8");
	});

	it("reports cross-family prefix matches as ambiguous with every candidate", () => {
		const palette = [fakeModel("gpt-6-sol", "openai"), fakeModel("gpt-6-mini", "openai")];
		const result = resolveExplicitModel("gpt-6", palette);
		expect(result.status).toBe("ambiguous");
		expect(result.status === "ambiguous" && result.candidates.map((c) => c.id)).toEqual(["gpt-6-sol", "gpt-6-mini"]);
	});

	it("reports a prefix spanning two providers as ambiguous before any family check", () => {
		const palette = [fakeModel("gpt-6-sol", "openai"), fakeModel("gpt-6-sol", "anthropic")];
		const result = resolveExplicitModel("gpt-6", palette);
		expect(result.status).toBe("ambiguous");
		expect(result.status === "ambiguous" && result.candidates.map((c) => c.provider)).toEqual([
			"openai",
			"anthropic",
		]);
	});
});

describe("resolveExplicitModel — fail-closed lexical rules", () => {
	it("returns none for an unknown id", () => {
		expect(resolveExplicitModel("no-such-model", [fakeModel("claude-haiku-4-5", "anthropic")]).status).toBe("none");
	});

	it("does not apply generation aliases", () => {
		const result = resolveExplicitModel("sonnet", [fakeModel("claude-sonnet-4-5", "anthropic")]);
		expect(result.status, "a generic alias must not silently pick a model; the candidate-list error refines the input").toBe(
			"none",
		);
	});

	it("matches case-sensitively", () => {
		const result = resolveExplicitModel("GPT-6-SOL", [fakeModel("gpt-6-sol", "openai")]);
		expect(result.status).toBe("none");
	});

	it("trims surrounding whitespace before matching", () => {
		const result = resolveExplicitModel("  claude-haiku  ", [
			fakeModel("claude-haiku-4-5", "anthropic"),
			fakeModel("claude-haiku-4-5-20251001", "anthropic"),
		]);
		expect(result.status === "resolved" && result.model.id).toBe("claude-haiku-4-5-20251001");
	});

	it("treats blank input as unspecified", () => {
		expect(resolveExplicitModel("", [fakeModel("m", "p")]).status).toBe("none");
		expect(resolveExplicitModel("   ", [fakeModel("m", "p")]).status).toBe("none");
	});
});

describe("buildExplicitModelPalette", () => {
	it("filters the registry snapshot by the injected runnable predicate in registry mode", () => {
		const channel: ExplicitModelChannel = { source: "registry" };
		const palette = buildExplicitModelPalette({
			channel,
			registry: fakeRegistry([fakeModel("a", "p"), fakeModel("b", "p"), fakeModel("c", "p")]),
			isRunnable: (model: any) => model.id !== "b",
		});
		expect(palette.map((model) => model.id)).toEqual(["a", "c"]);
	});

	it("resolves list entries against the child registry and warns on unresolvable ones", () => {
		const warns: string[] = [];
		const channel: ExplicitModelChannel = {
			source: "list",
			models: [{ model: "m1" }, { model: "ghost", provider: "p" }, { model: "m1", provider: "other" }],
		};
		const palette = buildExplicitModelPalette({
			channel,
			registry: fakeRegistry([fakeModel("m1", "p")]),
			isRunnable: () => true,
			warn: (message: string) => warns.push(message),
		});
		expect(palette.map((model) => model.id)).toEqual(["m1"]);
		expect(
			warns.length,
			"a provider-qualified entry resolves strictly inside that provider, so 'other' must be dropped with a warning too",
		).toBe(2);
		expect(warns.join(" ")).toContain("ghost");
	});

	it("warns and drops list entries whose resolved model fails the runnable predicate", () => {
		const warns: string[] = [];
		const channel: ExplicitModelChannel = { source: "list", models: [{ model: "m1" }] };
		const palette = buildExplicitModelPalette({
			channel,
			registry: fakeRegistry([fakeModel("m1", "p")]),
			isRunnable: () => false,
			warn: (message: string) => warns.push(message),
		});
		expect(palette).toEqual([]);
		expect(warns.length).toBe(1);
	});
});

describe("formatExplicitModelError", () => {
	it("lists the palette capped at 20 entries with the overflow reported as a count", () => {
		const palette = Array.from({ length: 25 }, (_, i) => fakeModel(`m${i}`, "p"));
		const message = formatExplicitModelError("nope", { status: "none" }, palette);
		expect(message).toContain("nope");
		expect(message).toContain("p/m0");
		expect(message).not.toContain("p/m20");
		expect(message).toContain("and 5 more");
	});

	it("states the empty-palette case instead of listing nothing", () => {
		const message = formatExplicitModelError("nope", { status: "none" }, []);
		expect(message).toContain("nope");
		expect(message).toContain("empty palette");
	});

	it("lists every ambiguous candidate as provider/id", () => {
		const palette = [fakeModel("gpt-6-sol", "openai"), fakeModel("gpt-6-mini", "openai")];
		const resolution = resolveExplicitModel("gpt-6", palette);
		const message = formatExplicitModelError("gpt-6", resolution, palette);
		expect(message).toContain("gpt-6");
		expect(message).toContain("openai/gpt-6-sol, openai/gpt-6-mini");
	});
});
