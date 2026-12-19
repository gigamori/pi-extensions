import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PKG_ROOT = fileURLToPath(new URL("../", import.meta.url));
const PROMPT = fileURLToPath(new URL("./prompts/wiki-ingest-sessions.md", import.meta.url));
const SESSION_PLAN_VERB = "session-plan";
const PYTHON_REQUIREMENT = ">=3.11";
const SPAWN_TIMEOUT_MS = 60000;

const WIKI_ROOT = "/wiki-root";
const PJ = "pj-value";
const SID = "sid-0001";
const KIND = "fe_pi_log";
const PLACEHOLDERS: Record<string, string> = {
	"<llmwiki_bin_dir>": "/bin-dir",
	"<wiki root>": WIKI_ROOT,
	"<pj name>": PJ,
	"<session-set sid>": SID,
};

const PARSE_SCRIPT = [
	"import json, shlex, sys",
	"sys.path.insert(0, sys.argv[1])",
	"from llmwiki.ingest.ingest_driver import _parse_opts",
	"tokens = shlex.split(sys.argv[2])",
	`pos, opts = _parse_opts(tokens[tokens.index(${JSON.stringify(SESSION_PLAN_VERB)}) + 1:])`,
	"print(json.dumps({'pos': pos, 'opts': opts}))",
].join("\n");

const uvAvailable = (() => {
	try {
		return spawnSync("uv", ["--version"]).status === 0;
	} catch {
		return false;
	}
})();

const d = uvAvailable ? describe : describe.skip;

function sessionPlanLines(): string[] {
	return readFileSync(PROMPT, "utf-8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.startsWith("uv run") && l.includes(`ingest ${SESSION_PLAN_VERB}`));
}

function withPlaceholders(line: string): string {
	let out = line;
	for (const [from, to] of Object.entries(PLACEHOLDERS)) {
		out = out.split(from).join(to);
	}
	return out;
}

describe("/wiki-ingest-sessions session-plan invocation", () => {
	it("is written as exactly one line", () => {
		expect(sessionPlanLines()).toHaveLength(1);
	});
});

d("/wiki-ingest-sessions session-plan flags (real driver parser)", () => {
	it(
		"delivers every flag value to the driver",
		() => {
			const line = withPlaceholders(sessionPlanLines()[0]!);
			const res = spawnSync(
				"uv",
				["run", "--no-project", "--python", PYTHON_REQUIREMENT, "python", "-c", PARSE_SCRIPT, PKG_ROOT, line],
				{ encoding: "utf-8", shell: false, env: { ...process.env, PYTHONUTF8: "1" } },
			);
			expect(res.status, res.stderr).toBe(0);
			const { pos, opts } = JSON.parse(res.stdout) as { pos: string[]; opts: Record<string, string> };
			expect(
				pos,
				"the wiki root must be the only positional: the driver reads only --key=value, so a space-separated value lands here and its flag arrives empty",
			).toEqual([WIKI_ROOT]);
			expect(opts.kind).toBe(KIND);
			expect(opts.pj).toBe(PJ);
			expect(opts.sid).toBe(SID);
		},
		SPAWN_TIMEOUT_MS,
	);
});
