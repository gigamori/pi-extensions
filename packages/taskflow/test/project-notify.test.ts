import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findStateRoot, isTaskflowReadonly, readProjectFromState, taskflowReadonlyStateDir } from "../src/project-notify.js";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, existsSync: (path: fs.PathLike) => actual.existsSync(path) };
});

let root: string;

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-project-notify-")));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("findStateRoot", () => {
	it("returns the starting directory when it holds _projects/_state itself", () => {
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		expect(findStateRoot(root)).toBe(root);
	});

	it("walks up to the nearest ancestor holding _projects/_state", () => {
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		const nested = join(root, "a", "b", "c");
		mkdirSync(nested, { recursive: true });
		expect(findStateRoot(nested)).toBe(root);
	});

	it("returns undefined when no ancestor holds _projects/_state", () => {
		const nested = join(root, "a", "b");
		mkdirSync(nested, { recursive: true });
		const exists = vi.spyOn(fs, "existsSync").mockReturnValue(false);
		try {
			expect(findStateRoot(nested)).toBeUndefined();
			expect(exists).toHaveBeenCalled();
		} finally {
			exists.mockRestore();
		}
		expect(fs.existsSync(nested)).toBe(true);
	});
});

describe("readProjectFromState", () => {
	function seed(sessionId: string, content: string): void {
		const stateDir = join(root, "_projects", "_state");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, `${sessionId}.json`), content, "utf-8");
	}

	it("returns undefined when the state file does not exist", () => {
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		expect(readProjectFromState(root, "missing-session")).toBeUndefined();
	});

	it("returns the project field's string value", () => {
		seed("sid-1", JSON.stringify({ project: "pi-extensions-dev" }));
		expect(readProjectFromState(root, "sid-1")).toBe("pi-extensions-dev");
	});

	it("returns an empty string as-is, distinct from undefined", () => {
		seed("sid-2", JSON.stringify({ project: "" }));
		expect(readProjectFromState(root, "sid-2")).toBe("");
	});

	it("returns undefined when the project key is absent", () => {
		seed("sid-3", JSON.stringify({ origin: "cc" }));
		expect(readProjectFromState(root, "sid-3")).toBeUndefined();
	});

	it("returns undefined when the project key is not a string", () => {
		seed("sid-4", JSON.stringify({ project: 5 }));
		expect(readProjectFromState(root, "sid-4")).toBeUndefined();
	});

	it("returns undefined when the file is not valid JSON", () => {
		seed("sid-5", "{not json");
		expect(readProjectFromState(root, "sid-5")).toBeUndefined();
	});

	it("returns undefined when the top-level JSON value is an array", () => {
		seed("sid-6", JSON.stringify(["project"]));
		expect(readProjectFromState(root, "sid-6")).toBeUndefined();
	});

	it("finds the state file from a cwd nested below the state root", () => {
		seed("sid-7", JSON.stringify({ project: "harness-taskflow" }));
		const nested = join(root, "sub", "dir");
		mkdirSync(nested, { recursive: true });
		expect(readProjectFromState(nested, "sid-7")).toBe("harness-taskflow");
	});
});

describe("read-only mode (TASKFLOW_READONLY=1)", () => {
	let stateDir: string;
	let readonlyEnv: Record<string, string>;

	beforeEach(() => {
		stateDir = join(root, "shared-state");
		mkdirSync(stateDir, { recursive: true });
		readonlyEnv = { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: stateDir };
	});

	function seedReadonly(sessionId: string, content: string): void {
		writeFileSync(join(stateDir, `${sessionId}.json`), content, "utf-8");
	}

	function seedNormal(sessionId: string, project: string): void {
		mkdirSync(join(root, "_projects", "_state"), { recursive: true });
		writeFileSync(join(root, "_projects", "_state", `${sessionId}.json`), JSON.stringify({ project }), "utf-8");
	}

	it("reads the project from TASKFLOW_STATE_DIR/<sessionId>.json", () => {
		seedReadonly("ro-1", JSON.stringify({ project: "shared-pj", origin: "pi" }));
		expect(readProjectFromState(root, "ro-1", readonlyEnv)).toBe("shared-pj");
	});

	it("never falls back to _projects/_state, whether or not the state dir has the file", () => {
		seedNormal("ro-2", "owner-pj");
		expect(readProjectFromState(root, "ro-2", readonlyEnv), "no file in the state dir means no project").toBeUndefined();
		seedReadonly("ro-2", JSON.stringify({ project: "shared-pj" }));
		expect(readProjectFromState(root, "ro-2", readonlyEnv)).toBe("shared-pj");
	});

	it("keeps reading _projects/_state when the mode is off, and ignores TASKFLOW_STATE_DIR then", () => {
		seedNormal("ro-3", "owner-pj");
		seedReadonly("ro-3", JSON.stringify({ project: "shared-pj" }));
		expect(readProjectFromState(root, "ro-3", { TASKFLOW_STATE_DIR: stateDir })).toBe("owner-pj");
		expect(readProjectFromState(root, "ro-3", { ...readonlyEnv, TASKFLOW_READONLY: "0" })).toBe("owner-pj");
		expect(readProjectFromState(root, "ro-3")).toBe("owner-pj");
	});

	it.each(["true", "yes", "2", "on", ""])("is on only for the value 1, not %j (as readonly.py)", (value) => {
		seedNormal("ro-4", "owner-pj");
		expect(readProjectFromState(root, "ro-4", { ...readonlyEnv, TASKFLOW_READONLY: value })).toBe("owner-pj");
	});

	it("trims the value like the hook does", () => {
		seedReadonly("ro-5", JSON.stringify({ project: "shared-pj" }));
		expect(readProjectFromState(root, "ro-5", { ...readonlyEnv, TASKFLOW_READONLY: " 1 " })).toBe("shared-pj");
	});

	it("reports no project when TASKFLOW_STATE_DIR is unset or blank (a session that keeps no state)", () => {
		seedNormal("ro-6", "owner-pj");
		expect(readProjectFromState(root, "ro-6", { TASKFLOW_READONLY: "1" })).toBeUndefined();
		expect(readProjectFromState(root, "ro-6", { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: "  " })).toBeUndefined();
	});

	it("reports no project when TASKFLOW_STATE_DIR has a _projects component, even if the file is there", () => {
		const inside = join(root, "_projects", "_state");
		mkdirSync(inside, { recursive: true });
		writeFileSync(join(inside, "ro-7.json"), JSON.stringify({ project: "owner-pj" }), "utf-8");
		for (const dir of [inside, join(root, "_projects"), join(root, "_PROJECTS", "x"), `${root}/_projects//_state/`]) {
			expect(readProjectFromState(root, "ro-7", { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: dir }), dir).toBeUndefined();
		}
	});

	it("normalizes the directory before the _projects check, as os.path.abspath does", () => {
		seedReadonly("ro-8", JSON.stringify({ project: "shared-pj" }));
		const viaDotDot = join(root, "_projects", "..", "shared-state");
		expect(taskflowReadonlyStateDir(root, { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: viaDotDot })).toBe(stateDir);
		expect(readProjectFromState(root, "ro-8", { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: viaDotDot })).toBe("shared-pj");
	});

	it("resolves a relative TASKFLOW_STATE_DIR against the working directory, like the hook (cwd = session cwd)", () => {
		seedReadonly("ro-9", JSON.stringify({ project: "shared-pj" }));
		expect(readProjectFromState(root, "ro-9", { TASKFLOW_READONLY: "1", TASKFLOW_STATE_DIR: "shared-state" })).toBe("shared-pj");
	});

	it.each(["../ro-10", "sub/ro-10", "sub\\ro-10", "", "..", "/etc/passwd", "C:\\x"])(
		"reads nothing for a session id that would leave the state dir: %j",
		(sessionId) => {
			writeFileSync(join(root, "ro-10.json"), JSON.stringify({ project: "outside" }), "utf-8");
			mkdirSync(join(stateDir, "sub"), { recursive: true });
			writeFileSync(join(stateDir, "sub", "ro-10.json"), JSON.stringify({ project: "nested" }), "utf-8");
			expect(readProjectFromState(root, sessionId, readonlyEnv)).toBeUndefined();
		},
	);

	it("takes the mode and the directory from process.env when the adapter's env does not set them, and lets the adapter's env win", () => {
		seedReadonly("ro-11", JSON.stringify({ project: "shared-pj" }));
		vi.stubEnv("TASKFLOW_READONLY", "1");
		vi.stubEnv("TASKFLOW_STATE_DIR", stateDir);
		try {
			expect(isTaskflowReadonly()).toBe(true);
			expect(readProjectFromState(root, "ro-11")).toBe("shared-pj");
			expect(isTaskflowReadonly({ TASKFLOW_READONLY: "0" }), "the hook env is process.env overlaid by options.env").toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("returns undefined for a state file that is not JSON, not an object, or has no string project", () => {
		seedReadonly("ro-12", "{not json");
		seedReadonly("ro-13", JSON.stringify(["project"]));
		seedReadonly("ro-14", JSON.stringify({ project: 5 }));
		for (const id of ["ro-12", "ro-13", "ro-14", "absent"]) {
			expect(readProjectFromState(root, id, readonlyEnv), id).toBeUndefined();
		}
	});

	it("returns an empty project as-is, distinct from undefined", () => {
		seedReadonly("ro-15", JSON.stringify({ project: "" }));
		expect(readProjectFromState(root, "ro-15", readonlyEnv)).toBe("");
	});
});
