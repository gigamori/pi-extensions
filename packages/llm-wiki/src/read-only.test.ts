import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Spawned {
	verb: string;
	args: string[];
}

const spawned: Spawned[] = [];
const respond = vi.hoisted(() => ({
	fn: (_verb: string, _args: string[]): { stdout?: string; stderr?: string; code?: number } => ({ code: 2 }),
}));

vi.mock("node:child_process", () => ({
	spawn: (_cmd: string, args: string[]) => {
		const verb = args[3] ?? "";
		const rest = args.slice(4);
		spawned.push({ verb, args: rest });
		const out = respond.fn(verb, rest);
		return {
			stdout: {
				on: (ev: string, cb: (chunk: Buffer) => void) => {
					if (ev === "data" && out.stdout) cb(Buffer.from(out.stdout));
				},
			},
			stderr: {
				on: (ev: string, cb: (chunk: Buffer) => void) => {
					if (ev === "data" && out.stderr) cb(Buffer.from(out.stderr));
				},
			},
			stdin: { write: () => {}, end: () => {} },
			on: (ev: string, cb: (code: number) => void) => {
				if (ev === "close") setTimeout(() => cb(out.code ?? 0), 0);
			},
			kill: () => true,
		};
	},
}));

const { createLlmWiki, LLM_WIKI_READ_ONLY_FORM } = await import("./index.js");
const { resolveBaseDir } = await import("./exec-bridge.js");
const { readOnlyStateDir, readStateProject, resolveProjectWiki, wikiSelectsQmdBackend } = await import(
	"./read-only.js"
);

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

interface RegisteredTool {
	name: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: unknown,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

function register(opts: Parameters<typeof createLlmWiki>[0]) {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool: vi.fn((tool: RegisteredTool) => {
			tools.set(tool.name, tool);
		}),
		sendMessage: vi.fn(),
		on: vi.fn((event: string, handler: Handler) => {
			handlers.set(event, handler);
		}),
	} as unknown as ExtensionAPI;
	createLlmWiki({ execTimeoutMs: 5000, ...opts })(pi);
	return { handlers, tools, sendMessage: pi.sendMessage as ReturnType<typeof vi.fn> };
}

function ctxFor(cwd: string, sid: string) {
	return { cwd, isProjectTrusted: () => false, sessionManager: { getSessionId: () => sid } };
}

function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				out[`${full}/`] = "";
				walk(full);
			} else {
				out[full] = readFileSync(full, "utf-8");
			}
		}
	};
	walk(dir);
	return out;
}

function makeWiki(dir: string, schema = "---\nconfig:\n  search_backend: index\n---\n# schema\n"): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".llmwiki"), "version: 1\nschema: SCHEMA.md\n");
	writeFileSync(join(dir, "SCHEMA.md"), schema);
	return dir;
}

const SID = "11111111-2222-3333-4444-555555555555";
const HIT = "wiki wiki/a.md\n  matched 1/1: retry\n  L3 [Retry]: retry with backoff\n";

let work: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "llm-wiki-readonly-"));
	spawned.length = 0;
	respond.fn = (verb) => (verb === "search" ? { stdout: HIT } : { code: 2, stderr: "NO-WIKI\n" });
});

afterEach(() => {
	rmSync(work, { recursive: true, force: true });
});

describe("tool registration", () => {
	it("registers the read tools and neither wiki_init nor wiki_write in the read-only form", () => {
		const { tools } = register({ readOnly: { isReadableRoot: () => true } });
		expect([...tools.keys()].sort()).toEqual(["wiki_resolve_root", "wiki_search"]);
	});

	it("still registers wiki_init and wiki_write, and no read tool, without the option", () => {
		const { tools } = register({});
		expect([...tools.keys()].sort()).toEqual(["wiki_init", "wiki_write"]);
	});

	it("exports the version of the read-only form a host checks before passing the option", () => {
		expect(LLM_WIKI_READ_ONLY_FORM).toBe(1);
	});
});

describe("wiki_search", () => {
	it("searches a root the readable-roots decision accepts", async () => {
		const root = makeWiki(join(work, "wiki-in"));
		const readable = vi.fn((p: string) => resolve(p) === resolve(root));
		const { tools } = register({ readOnly: { isReadableRoot: readable } });

		const result = await tools
			.get("wiki_search")!
			.execute("t", { root, q: "retry backoff" }, undefined, undefined, ctxFor(work, SID));

		expect(result.content[0]?.text).toBe(HIT.trim());
		expect(readable).toHaveBeenCalledWith(resolve(root));
		const call = spawned.find((s) => s.verb === "search");
		expect(call?.args[0]).toBe(resolve(root));
		expect(call?.args).toContain("--q=retry backoff");
	});

	it("refuses a root outside the readable roots without starting llmwiki", async () => {
		const inside = makeWiki(join(work, "inside"));
		const outside = makeWiki(join(work, "outside"));
		const { tools } = register({ readOnly: { isReadableRoot: (p) => resolve(p).startsWith(resolve(inside)) } });

		await expect(
			tools.get("wiki_search")!.execute("t", { root: outside, q: "retry" }, undefined, undefined, ctxFor(work, SID)),
		).rejects.toThrow(/outside the folders this session may read/);
		await expect(
			tools.get("wiki_resolve_root")!.execute("t", { root: outside }, undefined, undefined, ctxFor(work, SID)),
		).rejects.toThrow(/outside the folders this session may read/);
		expect(spawned).toEqual([]);
	});

	it("refuses a relative root that resolves outside the readable roots", async () => {
		const inside = makeWiki(join(work, "inside"));
		makeWiki(join(work, "outside"));
		const { tools } = register({ readOnly: { isReadableRoot: (p) => resolve(p).startsWith(resolve(inside)) } });

		await expect(
			tools
				.get("wiki_search")!
				.execute("t", { root: "../outside", q: "retry" }, undefined, undefined, ctxFor(inside, SID)),
		).rejects.toThrow(/outside the folders this session may read/);
		expect(spawned).toEqual([]);
	});

	it("refuses every root when the host accepts none", async () => {
		const root = makeWiki(join(work, "wiki"));
		const { tools } = register({ readOnly: { isReadableRoot: () => false } });

		await expect(
			tools.get("wiki_search")!.execute("t", { root, q: "retry" }, undefined, undefined, ctxFor(work, SID)),
		).rejects.toThrow(/REFUSED/);
		expect(spawned).toEqual([]);
	});

	it("searches the wiki resolved from the working folder when no root is given", async () => {
		const root = makeWiki(join(work, "_llm-wiki"));
		respond.fn = (verb) =>
			verb === "search" ? { stdout: HIT } : { stdout: `${root.replace(/\\/g, "/")}\nworkspace\n` };
		const { tools } = register({ readOnly: { isReadableRoot: () => true } });

		await tools.get("wiki_search")!.execute("t", { q: "retry" }, undefined, undefined, ctxFor(work, SID));

		const resolveCall = spawned.find((s) => s.verb === "resolve-root");
		expect(resolveCall?.args).toEqual([]);
		expect(spawned.find((s) => s.verb === "search")?.args[0]).toBe(resolve(root));
	});

	it("reports that no wiki resolved", async () => {
		const { tools } = register({ readOnly: { isReadableRoot: () => true } });

		await expect(
			tools.get("wiki_search")!.execute("t", { q: "retry" }, undefined, undefined, ctxFor(work, SID)),
		).rejects.toThrow(/NO-WIKI/);
	});

	it("passes k through and returns the no-match notice when nothing matched", async () => {
		const root = makeWiki(join(work, "wiki"));
		respond.fn = () => ({ stderr: "[search] no page matched: zzz\n" });
		const { tools } = register({ readOnly: { isReadableRoot: () => true } });

		const result = await tools
			.get("wiki_search")!
			.execute("t", { root, q: "zzz", k: 3 }, undefined, undefined, ctxFor(work, SID));

		expect(result.content[0]?.text).toBe("[search] no page matched: zzz");
		expect(spawned.find((s) => s.verb === "search")?.args).toContain("--k=3");
	});

	it("refuses a wiki that selects the qmd search backend", async () => {
		const root = makeWiki(join(work, "wiki"), "---\nconfig:\n  search_backend: qmd\n---\n");
		const { tools } = register({ readOnly: { isReadableRoot: () => true } });

		await expect(
			tools.get("wiki_search")!.execute("t", { root, q: "retry" }, undefined, undefined, ctxFor(work, SID)),
		).rejects.toThrow(/qmd/);
		expect(spawned).toEqual([]);
	});
});

describe("wiki:on and wiki:off", () => {
	it("keeps the toggle in memory, writes nothing, and refuses a search while off", async () => {
		const root = makeWiki(join(work, "_llm-wiki"));
		const before = snapshot(work);
		respond.fn = (verb) =>
			verb === "search" ? { stdout: HIT } : { stdout: `${root.replace(/\\/g, "/")}\nworkspace\n` };
		const { handlers, tools } = register({ readOnly: { isReadableRoot: () => true } });
		const ctx = ctxFor(work, SID);

		await handlers.get("input")?.({ type: "input", text: "wiki:off please", source: "interactive" }, ctx);
		await expect(tools.get("wiki_search")!.execute("t", { q: "retry" }, undefined, undefined, ctx)).rejects.toThrow(
			/OFF/,
		);
		const offTurn = await handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", messageType: "user", systemPromptOptions: {} },
			ctx,
		);
		expect((offTurn as { message: { content: string } }).message.content).toContain("[wiki:off]");

		await handlers.get("input")?.({ type: "input", text: "wiki:on", source: "interactive" }, ctx);
		const result = await tools.get("wiki_search")!.execute("t", { q: "retry" }, undefined, undefined, ctx);
		expect(result.content[0]?.text).toBe(HIT.trim());

		expect(snapshot(work)).toEqual(before);
		expect(spawned.some((s) => s.verb === "toggle")).toBe(false);
	});

	it("keeps one session's toggle from another session's searches", async () => {
		const root = makeWiki(join(work, "wiki"));
		const { handlers, tools } = register({ readOnly: { isReadableRoot: () => true } });

		await handlers.get("input")?.({ type: "input", text: "wiki:off", source: "interactive" }, ctxFor(work, "sid-a"));

		const other = await tools
			.get("wiki_search")!
			.execute("t", { root, q: "retry" }, undefined, undefined, ctxFor(work, "sid-b"));
		expect(other.content[0]?.text).toBe(HIT.trim());
	});

	it("drops the toggle when the session shuts down", async () => {
		const root = makeWiki(join(work, "wiki"));
		const { handlers, tools } = register({ readOnly: { isReadableRoot: () => true } });
		const ctx = ctxFor(work, SID);
		await handlers.get("input")?.({ type: "input", text: "wiki:off", source: "interactive" }, ctx);

		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);

		const result = await tools.get("wiki_search")!.execute("t", { root, q: "retry" }, undefined, undefined, ctx);
		expect(result.content[0]?.text).toBe(HIT.trim());
	});

	it("ignores the filing marker in the read-only form", async () => {
		const root = makeWiki(join(work, "_llm-wiki"));
		respond.fn = () => ({ stdout: `${root.replace(/\\/g, "/")}\nworkspace\n` });
		const { handlers } = register({ readOnly: { isReadableRoot: () => true } });
		const ctx = ctxFor(work, SID);

		await handlers.get("input")?.(
			{ type: "input", text: "llm-wiki:file=page what changed?", source: "interactive" },
			ctx,
		);
		const turn = await handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", messageType: "user", systemPromptOptions: {} },
			ctx,
		);

		const content = (turn as { message: { content: string } }).message.content;
		expect(content).toContain("[wiki-active]");
		expect(content).not.toContain("[llm-wiki:file]");
		expect(content).not.toContain("llmwiki_bin_dir");
	});
});

describe("session_start", () => {
	it("installs no agent definition under the agent directory", async () => {
		const agentDir = join(work, "agent-dir");
		mkdirSync(agentDir, { recursive: true });
		const { handlers } = register({ agentDir, readOnly: { isReadableRoot: () => true } });

		await handlers.get("session_start")?.({ type: "session_start" }, ctxFor(work, SID));

		expect(readdirSync(agentDir)).toEqual([]);
	});

	it.skipIf(!existsSync(join(resolveBaseDir(), "dist", "agents")))(
		"does install agents without the option, so the empty directory above shows the form and not a broken fixture",
		async () => {
			const agentDir = join(work, "agent-dir");
			mkdirSync(agentDir, { recursive: true });
			const { handlers } = register({ agentDir });

			await handlers.get("session_start")?.({ type: "session_start" }, ctxFor(work, SID));

			expect(existsSync(join(agentDir, "agents"))).toBe(true);
		},
	);
});

describe("resources_discover", () => {
	it("offers only the read-only wiki-query skill and no prompt", async () => {
		const { handlers } = register({ readOnly: { isReadableRoot: () => true } });

		const found = (await handlers.get("resources_discover")?.({ type: "resources_discover" }, {})) as {
			skillPaths?: string[];
			promptPaths?: string[];
		};

		expect(found.skillPaths).toHaveLength(1);
		const skillPath = found.skillPaths![0]!;
		expect(skillPath.replace(/\\/g, "/")).toMatch(/\/dist\/skills\/wiki-query-readonly\/SKILL\.md$/);
		expect(found.promptPaths ?? []).toEqual([]);
	});

	it("offers the write-capable skills and the prompts without the option", async () => {
		const { handlers } = register({});

		const found = (await handlers.get("resources_discover")?.({ type: "resources_discover" }, {})) as {
			skillPaths: string[];
			promptPaths: string[];
		};

		expect(found.skillPaths.length).toBeGreaterThan(1);
		expect(found.promptPaths.length).toBeGreaterThan(0);
	});

	it("ships a wiki-query skill that names no write path and the search tool", () => {
		const text = readFileSync(new URL("./skills/wiki-query-readonly/SKILL.md", import.meta.url), "utf-8");

		expect(text).toMatch(/^name: wiki-query$/m);
		expect(text).toContain("wiki_search");
		for (const forbidden of ["uv run", "llmwiki", "wiki_write", "wiki_init", "--content-file"]) {
			expect(text, forbidden).not.toContain(forbidden);
		}
	});
});

describe("the project scope reads the taskflow state directory", () => {
	function projectFixture(): { cwd: string; stateDir: string; wiki: string } {
		const cwd = join(work, "ws");
		const wiki = makeWiki(join(cwd, "_projects", "alpha", "wiki"));
		const stateDir = join(work, "taskflow-state");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, `${SID}.json`), JSON.stringify({ project: "alpha" }));
		return { cwd, stateDir, wiki };
	}

	it("resolves the project wiki from TASKFLOW_STATE_DIR with no _projects/_state in the folder", async () => {
		const { cwd, stateDir, wiki } = projectFixture();
		vi.stubEnv("TASKFLOW_STATE_DIR", stateDir);
		vi.stubEnv("TASKFLOW_PROJECT_ROOTS", "");
		try {
			const { handlers, tools } = register({ readOnly: { isReadableRoot: () => true } });
			const ctx = ctxFor(cwd, SID);

			const resolved = await tools.get("wiki_resolve_root")!.execute("t", {}, undefined, undefined, ctx);
			expect(resolved.content[0]?.text.split("\n").slice(0, 2)).toEqual([resolve(wiki), "pj"]);

			const turn = await handlers.get("before_agent_start")?.(
				{ type: "before_agent_start", messageType: "user", systemPromptOptions: {} },
				ctx,
			);
			expect((turn as { message: { content: string } }).message.content).toContain(
				`active wiki: ${resolve(wiki)} (scope: pj)`,
			);
			expect(spawned.some((s) => s.verb === "resolve-root")).toBe(false);
			expect(existsSync(join(cwd, "_projects", "_state"))).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("takes the state directory from the option before the environment", async () => {
		const { cwd, stateDir, wiki } = projectFixture();
		vi.stubEnv("TASKFLOW_STATE_DIR", join(work, "nowhere"));
		vi.stubEnv("TASKFLOW_PROJECT_ROOTS", "");
		try {
			const { tools } = register({ readOnly: { isReadableRoot: () => true, taskflowStateDir: stateDir } });

			const resolved = await tools
				.get("wiki_resolve_root")!
				.execute("t", {}, undefined, undefined, ctxFor(cwd, SID));

			expect(resolved.content[0]?.text.split("\n")[0]).toBe(resolve(wiki));
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("treats a project wiki outside the readable roots as no wiki", async () => {
		const { cwd, stateDir } = projectFixture();
		vi.stubEnv("TASKFLOW_PROJECT_ROOTS", "");
		try {
			const { handlers } = register({ readOnly: { isReadableRoot: () => false, taskflowStateDir: stateDir } });

			const turn = await handlers.get("before_agent_start")?.(
				{ type: "before_agent_start", messageType: "user", systemPromptOptions: {} },
				ctxFor(cwd, SID),
			);

			expect(turn).toBeUndefined();
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("skips the project scope when no state directory is given, and does not read the folder's own _projects/_state", async () => {
		const { cwd } = projectFixture();
		mkdirSync(join(cwd, "_projects", "_state"), { recursive: true });
		writeFileSync(join(cwd, "_projects", "_state", `${SID}.json`), JSON.stringify({ project: "alpha" }));
		vi.stubEnv("TASKFLOW_STATE_DIR", "");
		vi.stubEnv("TASKFLOW_PROJECT_ROOTS", "");
		try {
			const { tools } = register({ readOnly: { isReadableRoot: () => true } });

			await expect(
				tools.get("wiki_resolve_root")!.execute("t", {}, undefined, undefined, ctxFor(cwd, SID)),
			).rejects.toThrow(/NO-WIKI/);
			expect(spawned.find((s) => s.verb === "resolve-root")?.args).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe("read-only helpers", () => {
	it("rejects a state directory with a _projects component and a blank one", () => {
		expect(readOnlyStateDir(work, join(work, "_projects", "_state"), {})).toBeUndefined();
		expect(readOnlyStateDir(work, "  ", {})).toBeUndefined();
		expect(readOnlyStateDir(work, undefined, {})).toBeUndefined();
		expect(readOnlyStateDir(work, "state", {})).toBe(join(work, "state"));
		expect(readOnlyStateDir(work, undefined, { TASKFLOW_STATE_DIR: join(work, "s") })).toBe(join(work, "s"));
	});

	it("reads no state for a session id that would leave the state directory", () => {
		const stateDir = join(work, "state");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(work, "escape.json"), JSON.stringify({ project: "alpha" }));
		writeFileSync(join(stateDir, "ok.json"), JSON.stringify({ project: " alpha " }));

		expect(readStateProject(stateDir, "../escape")).toBeUndefined();
		expect(readStateProject(stateDir, "")).toBeUndefined();
		expect(readStateProject(stateDir, "missing")).toBeUndefined();
		expect(readStateProject(stateDir, "ok")).toBe("alpha");
	});

	it("searches every container of TASKFLOW_PROJECT_ROOTS in order", () => {
		const first = join(work, "first");
		const second = join(work, "second");
		mkdirSync(first, { recursive: true });
		const wiki = makeWiki(join(second, "alpha", "wiki"));
		const stateDir = join(work, "state");
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, `${SID}.json`), JSON.stringify({ project: "alpha" }));
		const env = { TASKFLOW_PROJECT_ROOTS: `${first};${second}` };

		expect(resolveProjectWiki(work, SID, stateDir, env)).toEqual({ root: wiki, scope: "pj" });
		expect(resolveProjectWiki(work, "other-session", stateDir, env)).toBeUndefined();
	});

	it("needs the qmd backend line inside the config block of the marker's schema file", () => {
		const qmd = makeWiki(join(work, "qmd"), "---\nconfig:\n  search_backend: qmd\n---\n");
		const index = makeWiki(join(work, "index"), "---\nconfig:\n  search_backend: index\n---\n");
		const none = makeWiki(join(work, "none"), "# schema\n");

		expect(wikiSelectsQmdBackend(qmd)).toBe(true);
		expect(wikiSelectsQmdBackend(index)).toBe(false);
		expect(wikiSelectsQmdBackend(none)).toBe(false);
		expect(wikiSelectsQmdBackend(join(work, "absent"))).toBe(false);
	});
});
