import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExecBridgeError, execLlmwiki, resolveRoot } from "./exec-bridge.js";

const uvAvailable = (() => {
	try {
		return spawnSync("uv", ["--version"]).status === 0;
	} catch {
		return false;
	}
})();

const d = uvAvailable ? describe : describe.skip;

function makeWiki(dir: string): string {
	mkdirSync(join(dir, "wiki", "derived"), { recursive: true });
	writeFileSync(join(dir, "wiki", "alpha.md"), "a", "utf-8");
	writeFileSync(join(dir, ".llmwiki"), "version: 1\nschema: SCHEMA.md\n", "utf-8");
	writeFileSync(join(dir, "SCHEMA.md"), "---\nconfig:\n---\n# SCHEMA", "utf-8");
	return dir;
}

const createdDirs: string[] = [];

function tmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "llmwiki-contract-"));
	createdDirs.push(dir);
	return dir;
}

d("cli boundary contract (real uv spawn)", () => {
	beforeAll(async () => {
		if (!uvAvailable) return;
		try {
			await execLlmwiki("resolve-root", [], { cwd: tmpdir(), timeoutMs: 120000 });
		} catch {}
	}, 120000);

	afterAll(() => {
		for (const dir of createdDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
		const leaked = createdDirs.filter((dir) => existsSync(dir));
		expect(leaked, `leaked temp dir(s) not cleaned up: ${leaked.join(", ")}`).toEqual([]);
	});

	it("unknown verb rejects (EX_USAGE 64 → ExecBridgeError, not a silent sentinel)", async () => {
		await expect(execLlmwiki("no-such-verb", [], { cwd: tmpdir(), timeoutMs: 60000 })).rejects.toBeInstanceOf(
			ExecBridgeError,
		);
	}, 60000);

	it("resolve-root on a non-wiki cwd returns the NO-WIKI sentinel (rc2 → null)", async () => {
		const dir = tmp();
		const r = await resolveRoot(dir, 60000);
		expect(r).toBeNull();
	}, 60000);

	it("resolve-root on a wiki cwd returns { root, scope } split on the newline", async () => {
		const dir = makeWiki(tmp());
		const r = await resolveRoot(dir, 60000);
		expect(r).not.toBeNull();
		expect(r!.scope).toBe("cwd");
		expect(r!.root.length).toBeGreaterThan(0);
		expect(r!.root, "neither half may carry the other’s separator or the retired tab form").not.toContain("\t");
		expect(r!.root).not.toContain("\n");
		expect(r!.scope).not.toContain("\n");
	}, 60000);

	it("resolve-root prints one value per line (no tab-separated pair)", async () => {
		const dir = makeWiki(tmp());
		const res = await execLlmwiki("resolve-root", [], { cwd: dir, timeoutMs: 60000 });
		expect(res.exitCode).toBe(0);
		expect(
			res.stdout,
			"the tab form must be gone from the CLI itself, not merely unused by the bridge helper",
		).not.toContain("\t");
		const lines = res.stdout.split("\n").filter((l) => l.trim() !== "");
		expect(lines).toHaveLength(2);
		expect(lines[1]!.trim()).toBe("cwd");
	}, 60000);

	it("scan-pages on a non-wiki dir fails CLOSED (rc2 sentinel NOT-A-WIKI, empty stdout)", async () => {
		const dir = tmp();
		const res = await execLlmwiki("scan-pages", [dir], { cwd: dir, timeoutMs: 60000 });
		expect(res.exitCode).toBe(2);
		expect(res.stderr).toContain("NOT-A-WIKI");
		expect(res.stdout.trim()).toBe("");
	}, 60000);

	it("resolve-root --sid selects that session's state file, not the newer one", async () => {
		const dir = tmp();
		const state = join(dir, "_projects", "_state");
		mkdirSync(state, { recursive: true });
		const mkPjWiki = (project: string): string => {
			const wiki = join(dir, "_projects", project, "wiki");
			mkdirSync(wiki, { recursive: true });
			writeFileSync(join(wiki, ".llmwiki"), "version: 1\nschema: SCHEMA.md\n", "utf-8");
			return wiki;
		};
		mkPjWiki("projA");
		mkPjWiki("projB");
		const fileA = join(state, "sidA.json");
		const fileB = join(state, "sidB.json");
		writeFileSync(fileA, JSON.stringify({ project: "projA" }), "utf-8");
		writeFileSync(fileB, JSON.stringify({ project: "projB" }), "utf-8");
		utimesSync(fileA, new Date(1000), new Date(1000));
		utimesSync(fileB, new Date(2000), new Date(2000));

		const res = await execLlmwiki("resolve-root", ["--sid", "sidA"], { cwd: dir, timeoutMs: 60000 });
		expect(res.exitCode).toBe(0);
		const root = res.stdout.split("\n")[0]!.trim();
		expect(root.replace(/\\/g, "/")).toContain("projA/wiki");
	}, 60000);
});
