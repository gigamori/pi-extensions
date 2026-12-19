import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCatalog, selectExtensions } from "../src/catalog.js";
import {
	buildCliChildExtensionCatalog,
	buildInheritedExtensionEntries,
	CLI_CHILD_DECLARED_ONLY_IDS,
} from "../src/catalog-cli.js";
import { isModelRunnable } from "../src/runnable.js";
import { getChildServices } from "../src/services.js";

let root: string;
let agentDir: string;
let cwd: string;

function writePackage(name: string): string {
	const dir = join(root, "pkgs", name.replace("/", "__"));
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ name, version: "0.0.0", pi: { extensions: ["./index.js"] } }),
	);
	writeFileSync(join(dir, "index.js"), "export default function () {}\n");
	return dir;
}

function writeLocalExtension(fileName: string): string {
	const file = join(root, "local", fileName);
	mkdirSync(join(root, "local"), { recursive: true });
	writeFileSync(file, "export default function () {}\n");
	return file;
}

function writeEntryPackage(dir: string, manifest: Record<string, unknown>, entry = "dist/index.js"): string {
	const file = join(dir, entry);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.0.0", ...manifest }));
	writeFileSync(file, "export default function () {}\n");
	return file;
}

function writeSettings(dir: string, settings: unknown): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-inherited-")));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("inherited extension entries", () => {
	it("lists settings packages by package name and top-level local extensions by a local id", async () => {
		const pkg = writePackage("@t/global-router");
		const local = writeLocalExtension("my-ext.js");
		writeSettings(agentDir, { packages: [pkg], extensions: [local] });
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		const byId = new Map(entries.map((entry) => [entry.id, entry]));
		expect(byId.get("@t/global-router")?.paths?.[0]).toMatch(/index\.js$/);
		expect(byId.get("local:my-ext")?.paths).toEqual([local]);
	});

	it("never lists pi's own builtin extensions", async () => {
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(entries.filter((entry) => entry.id.includes("builtin") || entry.paths?.some((p) => p.startsWith("builtin:")))).toEqual([]);
	});

	it("withholds a project-scope package when the settings manager is not trusted, and lists it when trusted", async () => {
		const pkg = writePackage("@t/project-router");
		writeSettings(join(cwd, ".pi"), { packages: [pkg] });
		const untrusted = await buildInheritedExtensionEntries({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
		});
		expect(untrusted.map((entry) => entry.id)).not.toContain("@t/project-router");
		const trusted = await buildInheritedExtensionEntries({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
		});
		expect(trusted.map((entry) => entry.id)).toContain("@t/project-router");
	});

	it("merges two entry paths of one package under a single id", async () => {
		const dir = join(root, "pkgs", "multi");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "@t/multi", version: "0.0.0", pi: { extensions: ["./a.js", "./b.js"] } }),
		);
		writeFileSync(join(dir, "a.js"), "export default function () {}\n");
		writeFileSync(join(dir, "b.js"), "export default function () {}\n");
		writeSettings(agentDir, { packages: [dir] });
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		const multi = entries.filter((entry) => entry.id === "@t/multi");
		expect(multi).toHaveLength(1);
		expect(multi[0]?.paths).toHaveLength(2);
	});
});

describe("CLI child extension catalog", () => {
	it("inherits settings packages and local extensions, and leaves the host-bound packages to a declaration", async () => {
		const router = writePackage("@t/router");
		const todolist = writePackage("@gigamori/pi-todolist");
		const self = writePackage("@gigamori/pi-subagent");
		const local = writeLocalExtension("my-ext.js");
		writeSettings(agentDir, { packages: [router, todolist, self], extensions: [local] });

		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		const catalog = buildCatalog(entries);

		const byDefault = selectExtensions(catalog, undefined, { defaultAll: true, excludedIds: ["@gigamori/pi-subagent"] });
		expect(byDefault.ids.sort()).toEqual(["@t/router", "local:my-ext"]);
		const declared = selectExtensions(catalog, ["@gigamori/pi-todolist"], { defaultAll: true });
		expect(declared.ids).toEqual(["@gigamori/pi-todolist"]);
		expect(declared.warnings).toEqual([]);
	});

	it("hands a CLI child the child-ledger entry of taskflow in place of the entry the parent loads", async () => {
		const dir = join(root, "pkgs", "taskflow");
		writeEntryPackage(dir, { name: "@gigamori/pi-taskflow", pi: { extensions: ["./dist/index.js"] } });
		writeFileSync(join(dir, "dist", "child.js"), "export default function () {}\n");
		writeSettings(agentDir, { packages: [dir] });

		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		const byDefault = selectExtensions(buildCatalog(entries), undefined, { defaultAll: true });

		expect(byDefault.ids).toEqual(["@gigamori/pi-taskflow"]);
		expect(byDefault.paths).toEqual([join(dir, "dist", "child.js")]);
	});

	it("leaves taskflow to a declaration that loads the parent's entry when its child-ledger entry is missing", async () => {
		const dir = join(root, "pkgs", "taskflow");
		const parentEntry = writeEntryPackage(dir, {
			name: "@gigamori/pi-taskflow",
			pi: { extensions: ["./dist/index.js"] },
		});
		writeSettings(agentDir, { packages: [dir] });

		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		const catalog = buildCatalog(entries);

		expect(selectExtensions(catalog, undefined, { defaultAll: true }).ids).toEqual([]);
		const declared = selectExtensions(catalog, ["@gigamori/pi-taskflow"], { defaultAll: true });
		expect(declared.ids).toEqual(["@gigamori/pi-taskflow"]);
		expect(declared.paths).toEqual([resolve(parentEntry)]);
	});

	it("hands a CLI child one child-ledger entry when taskflow is both a settings package and a top-level copy", async () => {
		const packaged = join(root, "pkgs", "taskflow");
		const copy = join(root, "outside", "taskflow");
		const manifest = { name: "@gigamori/pi-taskflow", pi: { extensions: ["dist/index.js"] } };
		writeEntryPackage(packaged, manifest);
		const copyEntry = writeEntryPackage(copy, manifest);
		for (const dir of [packaged, copy]) {
			writeFileSync(join(dir, "dist", "child.js"), "export default function () {}\n");
		}
		writeSettings(agentDir, { packages: [packaged], extensions: [copyEntry] });

		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		const byDefault = selectExtensions(buildCatalog(entries), undefined, { defaultAll: true });

		expect(byDefault.ids).toEqual(["@gigamori/pi-taskflow"]);
		expect(byDefault.paths).toHaveLength(1);
		expect([join(packaged, "dist", "child.js"), join(copy, "dist", "child.js")]).toContain(byDefault.paths[0]);
	});

	it("does not hand a CLI child an installed copy of the removed MCP package", async () => {
		const router = writePackage("@t/router");
		const mcp = writePackage("@gigamori/pi-mcp");
		writeSettings(agentDir, { packages: [router, mcp] });

		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		const catalog = buildCatalog(entries);

		expect(entries.map((entry) => entry.id)).toContain("@gigamori/pi-mcp");
		const byDefault = selectExtensions(catalog, undefined, { defaultAll: true });
		expect(byDefault.ids).toEqual(["@t/router"]);
		const declared = selectExtensions(catalog, ["@gigamori/pi-mcp"], { defaultAll: true });
		expect(declared.ids).toEqual(["@gigamori/pi-mcp"]);
	});

	it("withholds a project-scope package in an untrusted project", async () => {
		const pkg = writePackage("@t/project-router");
		writeSettings(join(cwd, ".pi"), { packages: [pkg] });
		const untrusted = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.map((entry) => entry.id)).not.toContain("@t/project-router");
		const trusted = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		expect(trusted.map((entry) => entry.id)).toContain("@t/project-router");
	});

	it("withholds an auto-discovered project-local extension in an untrusted project", async () => {
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "extensions", "project-only.js"), "export default function () {}\n");
		const untrusted = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.map((entry) => entry.id)).not.toContain("local:project-only");
		const trusted = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		expect(trusted.map((entry) => entry.id)).toContain("local:project-only");
	});
});

describe("a top-level copy of a package that declares its entry", () => {
	function idsByPath(entries: { id: string; paths?: string[] }[]): Map<string, string> {
		const map = new Map<string, string>();
		for (const entry of entries) for (const path of entry.paths ?? []) map.set(path, entry.id);
		return map;
	}

	it("is keyed by its package name and kept out of the CLI child default for every declared-only id", async () => {
		const plain = join(agentDir, "extensions", "plain.js");
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(plain, "export default function () {}\n");
		const entryByName = new Map<string, string>();
		for (const [index, name] of CLI_CHILD_DECLARED_ONLY_IDS.entries()) {
			const dir = join(agentDir, "extensions", `copy-${index}`);
			entryByName.set(name, writeEntryPackage(dir, { name, pi: { extensions: ["dist/index.js"] } }));
		}
		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		for (const [name, entry] of entryByName) {
			const found = entries.find((candidate) => candidate.id === name);
			expect(found?.paths, `no entry keyed ${name}`).toEqual([resolve(entry)]);
			expect(found?.declaredOnly, `${name} must be declared-only`).toBe(true);
		}
		expect(entries.map((entry) => entry.id)).not.toContain("local:dist");
		const selection = selectExtensions(buildCatalog(entries), undefined, { defaultAll: true });
		expect(selection.ids).toEqual(["local:plain"]);
	});

	it("is keyed by its package name when reached through a directory junction", async () => {
		const real = join(root, "real-subagent");
		writeEntryPackage(real, { name: "@t/linked", pi: { extensions: ["dist/index.js"] } });
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		symlinkSync(real, join(agentDir, "extensions", "linked"), "junction");
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(entries.map((entry) => entry.id)).toContain("@t/linked");
		expect(entries.map((entry) => entry.id)).not.toContain("local:dist");
	});

	it.each([
		["the package directory", (entry: string) => join(entry, "..", "..")],
		["the declared entry file", (entry: string) => entry],
	])("is keyed by its package name when settings extensions name %s", async (_label, pick) => {
		const entry = writeEntryPackage(join(root, "outside", "pkg"), {
			name: "@t/from-settings",
			pi: { extensions: ["dist/index.js"] },
		});
		writeSettings(agentDir, { extensions: [pick(entry)] });
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(idsByPath(entries).get(resolve(entry))).toBe("@t/from-settings");
	});

	it("gives two packages that share the entry path dist/index.js separate ids and paths", async () => {
		const first = writeEntryPackage(join(agentDir, "extensions", "first"), {
			name: "@t/first",
			pi: { extensions: ["dist/index.js"] },
		});
		const second = writeEntryPackage(join(agentDir, "extensions", "second"), {
			name: "@t/second",
			pi: { extensions: ["dist/index.js"] },
		});
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(entries.find((entry) => entry.id === "@t/first")?.paths).toEqual([resolve(first)]);
		expect(entries.find((entry) => entry.id === "@t/second")?.paths).toEqual([resolve(second)]);
	});

	it("skips a nameless dist/package.json and uses the named package above it", async () => {
		const dir = join(agentDir, "extensions", "outer");
		const entry = writeEntryPackage(dir, { name: "@t/outer", pi: { extensions: ["dist/index.js"] } });
		writeFileSync(join(dir, "dist", "package.json"), JSON.stringify({ type: "module" }));
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(idsByPath(entries).get(resolve(entry))).toBe("@t/outer");
	});

	it("is keyed by its package name when its package.json starts with a byte order mark", async () => {
		const dir = join(agentDir, "extensions", "bom");
		const manifest = { name: "@t/bom", version: "0.0.0", pi: { extensions: ["dist/index.js"] } };
		const entry = writeEntryPackage(dir, manifest);
		writeFileSync(join(dir, "package.json"), `\uFEFF${JSON.stringify(manifest)}`);
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(idsByPath(entries).get(resolve(entry))).toBe("@t/bom");
	});

	it("keeps local:dist when the nearest named package does not declare the entry but one above it does", async () => {
		const outer = join(agentDir, "extensions", "outer");
		const entry = writeEntryPackage(join(outer, "inner"), { name: "@t/inner" });
		writeFileSync(
			join(outer, "package.json"),
			JSON.stringify({ name: "@t/outer-pkg", version: "0.0.0", pi: { extensions: ["inner/dist/index.js"] } }),
		);
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(idsByPath(entries).get(resolve(entry))).toBe("local:dist");
		expect(entries.map((candidate) => candidate.id)).not.toContain("@t/outer-pkg");
	});

	it("keeps local:dist for a package that declares its entry but has no name", async () => {
		const entry = writeEntryPackage(join(agentDir, "extensions", "nameless"), { pi: { extensions: ["dist/index.js"] } });
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(idsByPath(entries).get(resolve(entry))).toBe("local:dist");
	});

	it("keeps local:<name> for a single file when the project package.json names a package", async () => {
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "project-pkg", version: "0.0.0" }));
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "extensions", "foo.js"), "export default function () {}\n");
		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		expect(entries.map((entry) => entry.id)).toContain("local:foo");
		expect(entries.map((entry) => entry.id)).not.toContain("project-pkg");
	});

	it("keeps local:<name> for a single file when the agent directory package.json names a package", async () => {
		writeFileSync(join(agentDir, "package.json"), JSON.stringify({ name: "agent-pkg", version: "0.0.0" }));
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "foo.js"), "export default function () {}\n");
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(entries.map((entry) => entry.id)).toContain("local:foo");
		expect(entries.map((entry) => entry.id)).not.toContain("agent-pkg");
	});

	it("keeps local:<dir> for an index.js directory whose package.json declares no pi entry", async () => {
		const dir = join(agentDir, "extensions", "foo");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@t/foo-pkg", version: "0.0.0" }));
		writeFileSync(join(dir, "index.js"), "export default function () {}\n");
		const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
		expect(entries.map((entry) => entry.id)).toContain("local:foo");
		expect(entries.map((entry) => entry.id)).not.toContain("@t/foo-pkg");
	});

	it.each([
		["a string", "dist/index.js"],
		["non-string items", [1, null, { a: 1 }]],
		["null", null],
	])("treats a project package.json whose pi.extensions is %s as declaring nothing", async (_label, extensions) => {
		writeFileSync(
			join(cwd, "package.json"),
			JSON.stringify({ name: "project-pkg", version: "0.0.0", pi: { extensions } }),
		);
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "extensions", "foo.js"), "export default function () {}\n");
		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		expect(entries.map((entry) => entry.id)).toContain("local:foo");
	});

	it.each([
		["a string", "x"],
		["null", null],
	])("treats a project package.json whose pi is %s as declaring nothing", async (_label, pi) => {
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "project-pkg", version: "0.0.0", pi }));
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "extensions", "foo.js"), "export default function () {}\n");
		const entries = await buildCliChildExtensionCatalog({ cwd, agentDir, projectTrusted: true });
		expect(entries.map((entry) => entry.id)).toContain("local:foo");
	});
});

describe("a child that inherits an extension", () => {
	it("has the extension's virtual model registered, and the runnability check accepts it", async () => {
		const dir = join(root, "pkgs", "virt");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "@t/virt", version: "0.0.0", pi: { extensions: ["./index.js"] } }),
		);
		writeFileSync(
			join(dir, "index.js"),
			'export default function (pi) {\n  pi.registerVirtualModel({ provider: "router", id: "auto", name: "Auto", route: () => { throw new Error("unused"); } });\n}\n',
		);
		writeSettings(agentDir, { packages: [dir] });
		const saved = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const entries = await buildInheritedExtensionEntries({ cwd, agentDir });
			const selection = selectExtensions(buildCatalog(entries), undefined, { defaultAll: true });
			const inheriting = await getChildServices(new Map(), {
				cwd,
				systemPrompt: "",
				extensionIds: selection.ids,
				additionalExtensionPaths: selection.paths,
				projectTrusted: true,
			});
			const model = inheriting.modelRuntime.getModel("router", "auto");
			expect(model).toBeDefined();
			expect(isModelRunnable(model!, inheriting.modelRuntime, () => false)).toBe(true);

			const bare = await getChildServices(new Map(), { cwd, systemPrompt: "", projectTrusted: true });
			expect(bare.modelRuntime.getModel("router", "auto")).toBeUndefined();
		} finally {
			if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = saved;
		}
	});
});
