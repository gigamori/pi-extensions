import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HAS_UV = spawnSync("uv", ["--version"], { shell: false }).status === 0;

const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const DRIVER = join(FIXTURES_DIR, "note-links-driver.py");
const HOOKS_DIR = join(FIXTURES_DIR, "..", "..", "vendor", "taskflow", "hooks");
const PROJECT_NAME = "r-12-legacy-pi-notes";
const TASK_REL = join("tasks", "1_in_progress", "2026-08-01_legacy-note-link.md");
const PROJECT_ROOT = join(FIXTURES_DIR, "_projects", PROJECT_NAME);
const TASK_PATH = join(PROJECT_ROOT, TASK_REL);

interface DriverResult {
	note_rels: string[];
	is_note_deliverable: boolean[];
	is_contained_note_rel: boolean[];
	reverse_index: Record<string, string[]>;
	owners: string[][];
	touched_sidecar_exists: boolean;
}

function runDriver(projectRoot: string = PROJECT_ROOT, taskPath: string = TASK_PATH): DriverResult {
	const result = spawnSync("uv", ["run", "--no-project", "python", DRIVER, HOOKS_DIR, projectRoot, taskPath], {
		shell: false,
		encoding: "utf-8",
		env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
	});
	return JSON.parse(result.stdout) as DriverResult;
}

describe.skipIf(!HAS_UV)("the unmodified CC note_links.py against the legacy Pi @notes fixture", () => {
	it("parses the bare-form @notes entry the legacy Pi writer produced", () => {
		const result = runDriver();
		expect(result.note_rels).toEqual(["project-notes/specs/legacy-note.md"]);
	});

	it("recognizes the linked note as a deliverable and as a contained note path", () => {
		const result = runDriver();
		expect(result.is_note_deliverable).toEqual([true]);
		expect(result.is_contained_note_rel).toEqual([true]);
	});

	it("resolves the task file as the note's owner via the reverse index", () => {
		const result = runDriver();
		expect(result.reverse_index["project-notes/specs/legacy-note.md"]).toEqual([TASK_PATH]);
		expect(result.owners).toEqual([[TASK_PATH]]);
	});

	it("has no .touched sidecar in the fixture's _projects/_state for this legacy-Pi session", () => {
		const result = runDriver();
		expect(result.touched_sidecar_exists).toBe(false);
	});

	it("reports a .touched sidecar placed in the fixture's _projects/_state", () => {
		const copyRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-r12-")));
		try {
			cpSync(join(FIXTURES_DIR, "_projects"), join(copyRoot, "_projects"), { recursive: true });
			mkdirSync(join(copyRoot, "_projects", "_state"));
			writeFileSync(join(copyRoot, "_projects", "_state", "legacy-session.touched"), "", "utf-8");
			const copiedProject = join(copyRoot, "_projects", PROJECT_NAME);
			const result = runDriver(copiedProject, join(copiedProject, TASK_REL));
			expect(result.touched_sidecar_exists).toBe(true);
		} finally {
			rmSync(copyRoot, { recursive: true, force: true });
		}
	});
});
