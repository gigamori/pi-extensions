import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const VENDOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor", "taskflow");
const MANIFEST_FILE = "MANIFEST.json";
const VENDOR_MD_FILE = "VENDOR.md";
const RECORDED_SOURCE = "- Source: ai-agent-toolkit/plugins/taskflow";
const ABSOLUTE_PATH = /(?:^|[^\w])(?:[A-Za-z]:[\\/]|\/(?=[\w.~-]))/;

type Manifest = Record<string, { sha256: string; size: number }>;

function sha256Of(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function filesOnDisk(root: string, dir = ""): string[] {
	return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		const rel = dir === "" ? entry.name : `${dir}/${entry.name}`;
		if (entry.isDirectory()) return entry.name === "__pycache__" ? [] : filesOnDisk(root, rel);
		return [rel];
	});
}

function vendorProblems(root: string): string[] {
	const manifest = JSON.parse(readFileSync(join(root, MANIFEST_FILE), "utf-8")) as Manifest;
	const problems: string[] = [];
	for (const relPath of filesOnDisk(root)) {
		if (relPath !== MANIFEST_FILE && relPath !== VENDOR_MD_FILE && !(relPath in manifest)) {
			problems.push(`not in MANIFEST: ${relPath}`);
		}
	}
	for (const [relPath, meta] of Object.entries(manifest)) {
		const absPath = join(root, relPath);
		if (!existsSync(absPath)) {
			problems.push(`missing on disk: ${relPath}`);
			continue;
		}
		if (sha256Of(absPath) !== meta.sha256 || statSync(absPath).size !== meta.size) {
			problems.push(`content differs: ${relPath}`);
		}
	}
	for (const file of [VENDOR_MD_FILE, MANIFEST_FILE]) {
		const text = readFileSync(join(root, file), "utf-8");
		if (ABSOLUTE_PATH.test(text)) {
			problems.push(`absolute path in ${file}`);
		}
	}
	return problems;
}

describe("vendor manifest", () => {
	it("is non-empty", () => {
		const manifest = JSON.parse(readFileSync(join(VENDOR_ROOT, MANIFEST_FILE), "utf-8")) as Manifest;
		expect(Object.keys(manifest).length).toBeGreaterThan(0);
	});

	it("matches the vendored files on disk, with no absolute path recorded", () => {
		expect(vendorProblems(VENDOR_ROOT)).toEqual([]);
	});
});

describe("vendor manifest checks on a tampered copy", () => {
	let copyRoot: string;

	beforeEach(() => {
		const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-vendor-")));
		copyRoot = join(tempRoot, "taskflow");
		cpSync(VENDOR_ROOT, copyRoot, { recursive: true });
	});

	afterEach(() => {
		rmSync(dirname(copyRoot), { recursive: true, force: true });
	});

	it("reports a one-byte change to a vendored file", () => {
		const target = join(copyRoot, "hooks", "session_init.py");
		const bytes = readFileSync(target);
		bytes[0] = bytes[0] === 0x23 ? 0x24 : 0x23;
		writeFileSync(target, bytes);
		expect(vendorProblems(copyRoot)).toContain("content differs: hooks/session_init.py");
	});

	it("reports a file the MANIFEST does not list", () => {
		const extra = join(copyRoot, "hooks", "extra.py");
		writeFileSync(extra, "print('extra')\n", "utf-8");
		expect(vendorProblems(copyRoot)).toContain("not in MANIFEST: hooks/extra.py");
	});

	it("does not report Python bytecode under __pycache__", () => {
		const bytecode = join(copyRoot, "scripts", "__pycache__", "check_progress.cpython-312.pyc");
		mkdirSync(dirname(bytecode), { recursive: true });
		writeFileSync(bytecode, "stale bytecode", "utf-8");
		expect(vendorProblems(copyRoot)).toEqual([]);
	});

	it.each([
		"C:/path/to/ai-agent-toolkit/plugins/taskflow",
		"/path/to/ai-agent-toolkit/plugins/taskflow",
	])("reports the absolute path %s written after the Source label in VENDOR.md", (absolutePath) => {
		const vendorMd = join(copyRoot, VENDOR_MD_FILE);
		const text = readFileSync(vendorMd, "utf-8");
		expect(text).toContain(RECORDED_SOURCE);
		writeFileSync(vendorMd, text.replace(RECORDED_SOURCE, `- Source: ${absolutePath}`), "utf-8");
		expect(vendorProblems(copyRoot)).toContain(`absolute path in ${VENDOR_MD_FILE}`);
	});
});
