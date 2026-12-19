import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SYNC_SCRIPT = join("scripts", "sync-vendor.mjs");
const PLUGIN_DIR = join("plugins", "taskflow");
const VENDOR_DIR = join("vendor", "taskflow");
const PREVIOUS_COPY = join(VENDOR_DIR, "previous-copy.txt");
const GIT_HEAD = "HEAD";
const GIT_CONFIG = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.autocrlf=false"];
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const NEW_SKILL = "skills/new-skill/";
const PLUGIN_FILES: Record<string, string> = {
	".claude-plugin/plugin.json": '{ "name": "taskflow", "version": "0.0.0" }\n',
	"hooks/hooks.json": "{}\n",
	"scripts/tool.py": "print('tool')\n",
	"prompts/prompt.md": "prompt\n",
	"agents/agent.md": "agent\n",
	"skills/progress/SKILL.md": "progress\n",
	"skills/pj-rules/SKILL.md": "pj-rules\n",
	"skills/kanban/SKILL.md": "kanban\n",
};
const SYNC_TIMEOUT_MS = 30_000;

function writeFiles(root: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text, "utf-8");
	}
}

function git(repo: string, args: string[]): void {
	const result = spawnSync("git", [...GIT_CONFIG, "-C", repo, ...args], { encoding: "utf-8", shell: false });
	if (result.status !== EXIT_SUCCESS) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
}

describe("sync-vendor against the canonical skills directory", () => {
	let root: string;
	let canonical: string;
	let packageCopy: string;

	function commitPlugin(extraFiles: Record<string, string>): void {
		writeFiles(join(canonical, PLUGIN_DIR), { ...PLUGIN_FILES, ...extraFiles });
		git(canonical, ["init", "--quiet"]);
		git(canonical, ["add", "."]);
		git(canonical, ["commit", "--quiet", "-m", "fixture"]);
	}

	function runSync() {
		return spawnSync(process.execPath, [join(packageCopy, SYNC_SCRIPT), join(canonical, PLUGIN_DIR), GIT_HEAD], {
			encoding: "utf-8",
			shell: false,
			timeout: SYNC_TIMEOUT_MS,
		});
	}

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-sync-vendor-")));
		canonical = join(root, "canonical");
		packageCopy = join(root, "package");
		mkdirSync(dirname(join(packageCopy, SYNC_SCRIPT)), { recursive: true });
		copyFileSync(join(PACKAGE_ROOT, SYNC_SCRIPT), join(packageCopy, SYNC_SCRIPT));
		writeFiles(packageCopy, { [PREVIOUS_COPY]: "previous copy\n" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it(
		"stops before touching the vendor copy when a canonical skill is neither vendored nor excluded",
		() => {
			commitPlugin({ [`${NEW_SKILL}SKILL.md`]: "new\n" });
			const result = runSync();

			expect({
				status: result.status,
				namesTheSkill: result.stderr.includes(NEW_SKILL),
				previousCopyKept: existsSync(join(packageCopy, PREVIOUS_COPY)),
			}).toEqual({ status: EXIT_FAILURE, namesTheSkill: true, previousCopyKept: true });
		},
		SYNC_TIMEOUT_MS,
	);

	it(
		"copies the vendored skills and leaves the excluded kanban skill out",
		() => {
			commitPlugin({});
			const result = runSync();

			expect({
				status: result.status,
				progress: existsSync(join(packageCopy, VENDOR_DIR, "skills", "progress", "SKILL.md")),
				pjRules: existsSync(join(packageCopy, VENDOR_DIR, "skills", "pj-rules", "SKILL.md")),
				kanban: existsSync(join(packageCopy, VENDOR_DIR, "skills", "kanban")),
			}).toEqual({ status: EXIT_SUCCESS, progress: true, pjRules: true, kanban: false });
		},
		SYNC_TIMEOUT_MS,
	);

	it(
		"counts only directories under skills as skills",
		() => {
			commitPlugin({ "skills/README.md": "readme\n" });

			expect(runSync().status).toBe(EXIT_SUCCESS);
		},
		SYNC_TIMEOUT_MS,
	);
});
