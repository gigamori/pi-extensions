import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_DIR, generateSkills } from "../src/skills-gen.js";
import { resolvePaths } from "../src/paths.js";

const sandbox = vi.hoisted(() => ({ dir: "", failRenames: false }));

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const fs = await import("node:fs");
	const path = await import("node:path");
	sandbox.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(actual.tmpdir(), "pi-taskflow-skills-gen-tmpdir-")));
	return { ...actual, tmpdir: () => sandbox.dir };
});

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			if (sandbox.failRenames) {
				throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
			}
			return actual.renameSync(...args);
		},
	};
});

let root: string;

afterAll(() => {
	rmSync(sandbox.dir, { recursive: true, force: true });
});

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-skills-gen-")));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function writeFakeVendor(vendorRoot: string, body: string): void {
	for (const name of ["progress", "pj-rules"]) {
		mkdirSync(join(vendorRoot, "skills", name), { recursive: true });
		writeFileSync(join(vendorRoot, "skills", name, "SKILL.md"), body, "utf-8");
	}
}

function forwardSlashes(path: string): string {
	return path.replace(/\\/g, "/");
}

function leftoverTmpFiles(dir: string): string[] {
	return ["progress", "pj-rules"].flatMap((name) => {
		const skillDir = join(dir, name);
		return existsSync(skillDir) ? readdirSync(skillDir).filter((entry) => entry.includes(".tmp-")) : [];
	});
}

describe("the test sandbox", () => {
	it("keeps the fallback dir out of the machine-wide temp dir", () => {
		expect(FALLBACK_DIR.startsWith(sandbox.dir)).toBe(true);
	});
});

describe("generateSkills against the real vendored skills", () => {
	it("leaves no ${CLAUDE_PLUGIN_ROOT} placeholder in the generated output", () => {
		const paths = resolvePaths();
		const generatedDir = join(root, "generated");
		const result = generateSkills(paths.vendorRoot, generatedDir, vi.fn());
		expect(result).toBeDefined();
		const progress = readFileSync(join(result!.progressDir, "SKILL.md"), "utf-8");
		const pjRules = readFileSync(join(result!.pjRulesDir, "SKILL.md"), "utf-8");
		expect(progress).not.toContain("${CLAUDE_PLUGIN_ROOT}");
		expect(pjRules).not.toContain("${CLAUDE_PLUGIN_ROOT}");
		expect(progress).toContain(paths.vendorRoot);
		expect(pjRules).toContain(paths.vendorRoot);
	});

	it("honors an explicit generatedDir option", () => {
		const paths = resolvePaths();
		const customDir = join(root, "custom-generated-dir");
		const result = generateSkills(paths.vendorRoot, customDir, vi.fn());
		expect(result?.dir).toBe(customDir);
		expect(result?.progressDir).toBe(join(customDir, "progress"));
		expect(result?.pjRulesDir).toBe(join(customDir, "pj-rules"));
	});
});

describe("generateSkills hash-based skip and overwrite", () => {
	it("does not rewrite the target file when its content already matches", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "front matter\n\nbody referencing ${CLAUDE_PLUGIN_ROOT}/scripts/x.py\n");
		const generatedDir = join(root, "generated");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		const targetFile = join(generatedDir, "progress", "SKILL.md");
		const past = new Date(Date.now() - 60 * 60 * 1000);
		utimesSync(targetFile, past, past);
		const beforeMtimeMs = statSync(targetFile).mtimeMs;

		generateSkills(vendorRoot, generatedDir, vi.fn());

		expect(statSync(targetFile).mtimeMs).toBe(beforeMtimeMs);
	});

	it("overwrites the target file when the rendered content changes", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "version one ${CLAUDE_PLUGIN_ROOT}\n");
		const generatedDir = join(root, "generated");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		const targetFile = join(generatedDir, "progress", "SKILL.md");
		const past = new Date(Date.now() - 60 * 60 * 1000);
		utimesSync(targetFile, past, past);

		writeFakeVendor(vendorRoot, "version two ${CLAUDE_PLUGIN_ROOT}\n");
		generateSkills(vendorRoot, generatedDir, vi.fn());

		const content = readFileSync(targetFile, "utf-8");
		expect(content).toContain("version two");
		expect(content).not.toContain("version one");
		expect(statSync(targetFile).mtimeMs).toBeGreaterThan(new Date(past).getTime());
	});

	it("does not leave a stale file behind at the same path after a content change", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "alpha ${CLAUDE_PLUGIN_ROOT}\n");
		const generatedDir = join(root, "generated");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		writeFakeVendor(vendorRoot, "beta ${CLAUDE_PLUGIN_ROOT}\n");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		const content = readFileSync(join(generatedDir, "pj-rules", "SKILL.md"), "utf-8");
		expect(content.trim()).toBe(`beta ${forwardSlashes(vendorRoot)}`);
	});
});

describe("generateSkills vendorRoot separators", () => {
	it.skipIf(process.platform !== "win32")("embeds a backslash vendorRoot with forward slashes only", () => {
		const vendorRoot = join(root, "vendor");
		expect(vendorRoot).toContain("\\");
		writeFakeVendor(vendorRoot, "run ${CLAUDE_PLUGIN_ROOT}/scripts/x.py\n");
		const generatedDir = join(root, "generated");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		const content = readFileSync(join(generatedDir, "progress", "SKILL.md"), "utf-8");
		expect(content).toBe(`run ${forwardSlashes(vendorRoot)}/scripts/x.py\n`);
	});

	it("embeds a forward-slash vendorRoot unchanged", () => {
		const vendorRoot = forwardSlashes(join(root, "vendor"));
		writeFakeVendor(vendorRoot, "run ${CLAUDE_PLUGIN_ROOT}/scripts/x.py\n");
		const generatedDir = join(root, "generated");
		generateSkills(vendorRoot, generatedDir, vi.fn());
		const content = readFileSync(join(generatedDir, "progress", "SKILL.md"), "utf-8");
		expect(content).toBe(`run ${vendorRoot}/scripts/x.py\n`);
	});
});

describe("generateSkills failure reporting", () => {
	afterEach(() => {
		sandbox.failRenames = false;
		rmSync(FALLBACK_DIR, { recursive: true, force: true });
	});

	it("logs nothing when generation succeeds", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "ok ${CLAUDE_PLUGIN_ROOT}\n");
		const log = vi.fn();
		generateSkills(vendorRoot, join(root, "generated"), log);
		expect(log).not.toHaveBeenCalled();
	});

	it("logs an unreadable vendor SKILL.md as a read failure", () => {
		const log = vi.fn();
		const result = generateSkills(join(root, "missing-vendor"), join(root, "generated"), log);
		expect(result).toBeUndefined();
		expect(log.mock.calls).toEqual([["error", expect.stringMatching(/failed to read .*SKILL\.md.*ENOENT/)]]);
	});

	it("removes its tmp file when the rename fails", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "rename-case ${CLAUDE_PLUGIN_ROOT}\n");
		const generatedDir = join(root, "generated");
		sandbox.failRenames = true;
		generateSkills(vendorRoot, generatedDir, vi.fn());
		expect([...leftoverTmpFiles(generatedDir), ...leftoverTmpFiles(FALLBACK_DIR)]).toEqual([]);
	});
});

describe("generateSkills fallback on a write failure", () => {
	afterEach(() => {
		rmSync(FALLBACK_DIR, { recursive: true, force: true });
	});

	it("falls back to the single os.tmpdir() dir when the primary dir cannot be created", () => {
		const vendorRoot = join(root, "vendor");
		writeFakeVendor(vendorRoot, "fallback-case ${CLAUDE_PLUGIN_ROOT}\n");
		const blockerFile = join(root, "blocked");
		writeFileSync(blockerFile, "not a directory", "utf-8");
		const generatedDir = join(blockerFile, "skills");
		const log = vi.fn();

		const result = generateSkills(vendorRoot, generatedDir, log);

		expect(result?.dir).toBe(FALLBACK_DIR);
		expect(readFileSync(join(FALLBACK_DIR, "progress", "SKILL.md"), "utf-8")).toContain("fallback-case");
		expect(log).toHaveBeenCalledWith("warn", expect.stringContaining(FALLBACK_DIR));
	});
});
