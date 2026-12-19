import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_ENTRIES = ["package.json", "README.md", "LICENSE", "vendor"];
const EXEC_PATH = process.env.npm_execpath;
const PNPM_CLI = EXEC_PATH !== undefined && /pnpm\.cjs$/.test(EXEC_PATH) && existsSync(EXEC_PATH) ? EXEC_PATH : undefined;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const PYCACHE_FILE = join("vendor", "taskflow", "hooks", "__pycache__", "session_init.cpython-312.pyc");
const PACK_TIMEOUT_MS = 60_000;

function replaceWorkspaceSpecifiers(manifestPath: string): void {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Record<string, Record<string, string> | undefined>;
	for (const field of DEPENDENCY_FIELDS) {
		const specifiers = manifest[field] ?? {};
		for (const [name, range] of Object.entries(specifiers)) {
			if (range.startsWith("workspace:")) specifiers[name] = "*";
		}
	}
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
}

function packedFiles(packageDir: string): string[] {
	const result = spawnSync(process.execPath, [PNPM_CLI ?? "", "pack", "--dry-run", "--json"], {
		cwd: packageDir,
		encoding: "utf-8",
		shell: false,
		timeout: PACK_TIMEOUT_MS,
	});
	const pack = JSON.parse(result.stdout) as { files: Array<{ path: string }> };
	return pack.files.map((file) => file.path).sort();
}

describe.skipIf(PNPM_CLI === undefined)("the npm package file list", () => {
	let copyRoot: string;

	beforeEach(() => {
		copyRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-pack-")));
		for (const entry of PACKAGE_ENTRIES) {
			cpSync(join(PACKAGE_ROOT, entry), join(copyRoot, entry), { recursive: true });
		}
		replaceWorkspaceSpecifiers(join(copyRoot, "package.json"));
	});

	afterEach(() => {
		rmSync(copyRoot, { recursive: true, force: true });
	});

	it(
		"ships the vendored hooks and keeps vendor/.npmignore itself out",
		() => {
			const files = packedFiles(copyRoot);
			expect(files).toContain("vendor/taskflow/hooks/session_init.py");
			expect(files).not.toContain("vendor/.npmignore");
		},
		PACK_TIMEOUT_MS,
	);

	it(
		"leaves out a __pycache__ directory found in the vendor copy",
		() => {
			mkdirSync(dirname(join(copyRoot, PYCACHE_FILE)), { recursive: true });
			writeFileSync(join(copyRoot, PYCACHE_FILE), "stale bytecode", "utf-8");
			expect(packedFiles(copyRoot).filter((path) => path.includes("__pycache__"))).toEqual([]);
		},
		PACK_TIMEOUT_MS,
	);
});
