import { describe, expect, it } from "vitest";
import { buildCatalog, selectExtensions, type ExtensionCatalogEntry } from "../src/catalog.js";

const entry = (id: string, pipelineOrder?: number): ExtensionCatalogEntry =>
	pipelineOrder === undefined ? { id } : { id, pipelineOrder };

const catalog = () =>
	buildCatalog([
		entry("local:shell-guard"),
		entry("local:env-preamble", 1),
		entry("local:model-prompts", 2),
		entry("local:workspace-sandbox", 3),
		entry("@gigamori/pi-role-mode"),
	]);

describe("selectExtensions pipeline-order correction", () => {
	it("corrects a reversed declaration to env-preamble, model-prompts, workspace-sandbox", () => {
		const selection = selectExtensions(
			catalog(),
			["local:workspace-sandbox", "local:model-prompts", "local:env-preamble"],
			{ defaultAll: true },
		);
		expect(selection.ids).toEqual([
			"local:env-preamble",
			"local:model-prompts",
			"local:workspace-sandbox",
		]);
	});

	it("collapses a duplicated declaration to one entry and keeps the corrected order", () => {
		const selection = selectExtensions(
			catalog(),
			["local:model-prompts", "local:env-preamble", "local:model-prompts"],
			{ defaultAll: true },
		);
		expect(selection.ids).toEqual(["local:env-preamble", "local:model-prompts"]);
		expect(selection.paths).toEqual([]);
	});

	it("keeps non-pipeline entries in their slots and their own relative order", () => {
		const selection = selectExtensions(
			catalog(),
			["local:model-prompts", "@gigamori/pi-role-mode", "local:env-preamble", "local:shell-guard"],
			{ defaultAll: true },
		);
		expect(selection.ids).toEqual([
			"local:env-preamble",
			"@gigamori/pi-role-mode",
			"local:model-prompts",
			"local:shell-guard",
		]);
	});

	it("leaves a declaration without pipeline rows exactly as declared", () => {
		const selection = selectExtensions(catalog(), ["@gigamori/pi-role-mode", "local:shell-guard"], {
			defaultAll: true,
		});
		expect(selection.ids).toEqual(["@gigamori/pi-role-mode", "local:shell-guard"]);
	});

	it("leaves the catalog-order default set unchanged when the declaration is omitted", () => {
		const selection = selectExtensions(catalog(), undefined, { defaultAll: true });
		expect(selection.ids).toEqual([
			"local:shell-guard",
			"local:env-preamble",
			"local:model-prompts",
			"local:workspace-sandbox",
			"@gigamori/pi-role-mode",
		]);
	});

	it("unions a mandatory row once and corrects its order against declared rows", () => {
		const entries = [...catalog().values()].map((e) =>
			e.id === "local:model-prompts" ? { ...e, mandatory: true } : e,
		);
		const selection = selectExtensions(
			buildCatalog(entries),
			["local:workspace-sandbox", "local:env-preamble", "local:workspace-sandbox"],
			{ defaultAll: true },
		);
		expect(selection.ids).toEqual([
			"local:env-preamble",
			"local:model-prompts",
			"local:workspace-sandbox",
		]);
	});
});
