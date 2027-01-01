import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PROMPTS_DIR = new URL("./prompts/", import.meta.url);
const INDEX_TS = fileURLToPath(new URL("./index.ts", import.meta.url));
const PI_LOG_PROJECT_PY = fileURLToPath(new URL("../llmwiki/ingest/pi_log_project.py", import.meta.url));

const EXPECTED_PROMPTS = [
	"wiki-file.md",
	"wiki-ingest-docs.md",
	"wiki-ingest-sessions.md",
	"wiki-lint.md",
	"wiki-promote.md",
	"wiki-reindex.md",
];

const RETIRED_PROMPT = "wiki-ingest.md";

function promptText(name: string): string {
	return readFileSync(fileURLToPath(new URL(name, PROMPTS_DIR)), "utf-8");
}

const flat = (s: string): string => s.replace(/\s+/g, " ");

describe("prompt files on disk", () => {
	it("has exactly the expected set", () => {
		const found = readdirSync(fileURLToPath(PROMPTS_DIR))
			.filter((f) => f.endsWith(".md"))
			.sort();
		expect(found).toEqual([...EXPECTED_PROMPTS].sort());
	});

	it("does not carry the pre-rename wiki-ingest.md (aliasless hard cut)", () => {
		expect(existsSync(fileURLToPath(new URL(RETIRED_PROMPT, PROMPTS_DIR)))).toBe(false);
	});
});

describe("index.ts registration", () => {
	const indexSrc = readFileSync(INDEX_TS, "utf-8");

	it("registers every prompt file that exists on disk", () => {
		for (const name of EXPECTED_PROMPTS) {
			expect(indexSrc).toContain(`"prompts", "${name}"`);
		}
	});

	it("registers no prompt path that is missing on disk", () => {
		const registered = [...indexSrc.matchAll(/"prompts",\s*"([^"]+)"/g)].map((m) => m[1]!);
		expect(registered.length).toBeGreaterThan(0);
		for (const name of registered) {
			expect(existsSync(fileURLToPath(new URL(name, PROMPTS_DIR)))).toBe(true);
		}
	});
});

describe("the renamed command", () => {
	it("titles itself /wiki-ingest-docs", () => {
		expect(promptText("wiki-ingest-docs.md")).toMatch(/^# \/wiki-ingest-docs$/m);
	});

	it("names itself /wiki-ingest-docs in its usage line", () => {
		expect(promptText("wiki-ingest-docs.md")).toContain("Usage `/wiki-ingest-docs ");
	});

	it("leaves no /wiki-ingest reference behind in any prompt or skill", () => {
		const bare = /\/wiki-ingest(?!-docs|-sessions)/;
		for (const name of EXPECTED_PROMPTS) {
			expect(promptText(name), `${name} still references /wiki-ingest`).not.toMatch(bare);
		}
	});
});

describe("the pre-apply confirmation", () => {
	const SWEEPS = ["wiki-ingest-docs.md", "wiki-ingest-sessions.md"];
	const WRITE_BEARING = [...SWEEPS, "wiki-file.md"];

	it("is taken at the batch head in both sweep commands", () => {
		for (const name of SWEEPS) {
			expect(promptText(name), name).toContain("batch-head confirmation (D5)");
		}
	});

	it("is taken before `begin` in /wiki-file", () => {
		const text = promptText("wiki-file.md");
		expect(text).toContain("Ask BEFORE `begin`, not after.");
		expect(text).toContain("Do NOT ask again");
	});

	it("states the non-interactive rule in every write-bearing command", () => {
		for (const name of WRITE_BEARING) {
			const text = promptText(name);
			expect(text, name).toContain("A non-interactive run cannot answer this.");
			expect(text.replace(/\s+/g, " "), name).toMatch(/do NOT promote yourself to `write_mode=implicit`/);
			expect(text.replace(/\s+/g, " "), name).toMatch(/do NOT stall with a transaction open/);
		}
	});

	it("is explicitly excluded on wiki-query's NL filing path", () => {
		const skill = fileURLToPath(new URL("./skills/wiki-query/SKILL.md", import.meta.url));
		expect(readFileSync(skill, "utf-8")).toContain("No pre-apply confirmation for an answer already shown");
	});
});

describe("/wiki-file argument fixing", () => {
	const text = () => promptText("wiki-file.md");

	it("pins kind and cutoff on both flows", () => {
		expect(text()).toContain("--kind=fe_pi_log --cutoff=last-user");
		expect([...text().matchAll(/--kind=fe_pi_log --cutoff=last-user/g)].length).toBeGreaterThanOrEqual(2);
	});

	it("takes its source from the injected session_id, never a path", () => {
		expect(text()).toContain('ingest begin "<wiki root>" "<session_id>"');
		expect(text()).toMatch(/bare `session_id` from `\[wiki-active\]`, never a path/);
	});

	it("dispatches the stage workers by BARE name (pi resolves by frontmatter name)", () => {
		expect(text()).toContain("subagent_type: wiki-ingest-extract");
		expect(text()).not.toContain("llm-wiki:wiki-ingest-");
	});
});

describe("/wiki-file takes the axis overrides before the narrowing text", () => {
	const section = (from: string, to: string): string => {
		const text = promptText("wiki-file.md");
		const start = text.indexOf(from);
		const end = text.indexOf(to, start + from.length);
		expect(start, from).toBeGreaterThanOrEqual(0);
		expect(end, to).toBeGreaterThan(start);
		return flat(text.slice(start, end));
	};

	it("takes both overrides before what remains becomes narrowing text", () => {
		const parse = section("## Step 0a", "### Step 0b");
		const rest = parse.indexOf("What remains in `$ARGUMENTS`");
		expect(rest).toBeGreaterThanOrEqual(0);
		for (const token of ["`write_mode=<value>`", "`apply_fanout_k=<K>`"]) {
			const at = parse.indexOf(token);
			expect(at, token).toBeGreaterThanOrEqual(0);
			expect(at, token).toBeLessThan(rest);
		}
	});

	it("writes the begin flags only for an override the user gave", () => {
		expect(section("## Step 1 ", "## Step 2 ")).toContain(
			"`--write_mode` and `--apply_fanout_k` are present only when `$ARGUMENTS` carried that override",
		);
	});
});

describe("/wiki-ingest-docs never passes --kind", () => {
	const text = () => promptText("wiki-ingest-docs.md");

	it("states the rule", () => {
		expect(text()).toContain("NEVER pass `--kind` from this command (D11)");
	});

	it("keeps --kind out of its own begin invocation line", () => {
		const beginLine = text()
			.split("\n")
			.find((l) => l.includes("ingest begin") && l.includes("uv run"));
		expect(beginLine, "no begin invocation line found").toBeDefined();
		expect(beginLine).not.toContain("--kind");
	});

	it("no longer advertises a kind= axis to the user", () => {
		expect(text()).not.toContain("[kind=...]");
		expect(text()).not.toContain("`kind=...`");
	});
});

describe("the projector's invocation denylist tracks the shipped prompts", () => {
	const denylist = (): Set<string> => {
		const py = readFileSync(PI_LOG_PROJECT_PY, "utf-8");
		const block = py.match(/_INVOCATION_H1S\s*=\s*frozenset\(\{([\s\S]*?)\}\)/);
		if (!block) throw new Error("_INVOCATION_H1S frozenset not found in pi_log_project.py");
		return new Set([...block[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
	};

	const bodyH1 = (name: string): string => {
		const raw = promptText(name).replace(/\r\n/g, "\n");
		const end = raw.startsWith("---") ? raw.indexOf("\n---", 3) : -1;
		const body = (end === -1 ? raw : raw.slice(end + 4)).trim();
		return body.split("\n")[0]!.trim();
	};

	it("lists exactly the H1 of every shipped prompt", () => {
		const h1s = EXPECTED_PROMPTS.map(bodyH1);
		for (const [i, h1] of h1s.entries()) {
			expect(h1, EXPECTED_PROMPTS[i]).toBe(`# /${EXPECTED_PROMPTS[i]!.replace(/\.md$/, "")}`);
		}
		expect([...denylist()].sort()).toEqual([...h1s].sort());
	});
});

describe("/wiki-ingest-docs hands enumerate's files to begin as they are (CWD base)", () => {
	const text = () => promptText("wiki-ingest-docs.md");

	it("no longer prefixes the wiki root onto an enumerated entry", () => {
		expect(text()).not.toContain("<wiki root>/<rel_path>");
		expect(text()).not.toContain("(F-6)");
	});

	it("passes each files entry unchanged as <source>", () => {
		expect(flat(text())).toContain("with that entry, unchanged, as `<source>`");
	});

	it("runs enumerate and every begin from one working directory, with no cd", () => {
		expect(flat(text())).toContain("Run `enumerate` and every `begin` of the loop from this same working directory");
		const driverLines = text()
			.split("\n")
			.filter((l) => l.includes('llmwiki-ingest" ingest '));
		expect(driverLines.length).toBeGreaterThan(0);
		for (const line of driverLines) {
			expect(line).not.toMatch(/\bcd\s/);
		}
	});

	it("documents base in enumerate's output", () => {
		expect(text()).toContain('"base": <directory>');
	});

	it("shows base at the batch-head confirmation", () => {
		const para = text()
			.replace(/\r\n/g, "\n")
			.split(/\n\s*\n/)
			.find((p) => p.includes("take the batch-head confirmation (D5)"));
		expect(para, "batch-head paragraph not found").toBeDefined();
		expect(para).toContain("`base`");
	});
});

describe("the shared transaction-residue rule", () => {
	const WRITE_BEARING = ["wiki-ingest-docs.md", "wiki-ingest-sessions.md", "wiki-file.md"];
	const HEADING = "## Transaction-residue rule — stop and report";
	const SIGNALS = [
		".llmwiki.lock already held",
		"stale-journal:",
		"no .llmwiki.txn sidecar",
		"REFUSED no-journal",
		"lock ownership mismatch",
	];

	const split = (name: string): { inside: string; outside: string } => {
		const text = promptText(name).replace(/\r\n/g, "\n");
		const start = text.indexOf(HEADING);
		if (start === -1) return { inside: "", outside: text };
		const next = text.indexOf("\n## ", start + HEADING.length);
		const end = next === -1 ? text.length : next;
		return { inside: text.slice(start, end), outside: text.slice(0, start) + text.slice(end) };
	};

	it("is carried exactly once by every write-bearing command", () => {
		for (const name of WRITE_BEARING) {
			expect(promptText(name).split(HEADING).length - 1, name).toBe(1);
		}
	});

	it("reads the same in all three commands", () => {
		const [first, ...rest] = WRITE_BEARING.map((n) => split(n).inside.trimEnd());
		expect(first!.length).toBeGreaterThan(0);
		for (const [i, body] of rest.entries()) {
			expect(body, WRITE_BEARING[i + 1]).toBe(first);
		}
	});

	it("quotes the driver's residue signals", () => {
		for (const name of WRITE_BEARING) {
			for (const signal of SIGNALS) {
				expect(split(name).inside, `${name}: ${signal}`).toContain(signal);
			}
		}
	});

	it("forbids abort, finish fail and a begin retry to the orchestrator", () => {
		for (const name of WRITE_BEARING) {
			expect(flat(split(name).inside), name).toContain(
				"Do NOT run `ingest abort`, do NOT call `finish fail`, and do NOT retry `begin`.",
			);
		}
	});

	it("names abort only inside the section", () => {
		for (const name of WRITE_BEARING) {
			expect(split(name).outside, name).not.toMatch(/ingest abort|`abort`/);
		}
	});
});

describe("the sweep loops never send a begin error or a dedup no-op to finish", () => {
	const SWEEPS = ["wiki-ingest-docs.md", "wiki-ingest-sessions.md"];

	it("routes a begin error past finish", () => {
		for (const name of SWEEPS) {
			const text = flat(promptText(name));
			expect(text, name).not.toContain("(a `begin` error after the marker check, a Stage error");
			expect(text, name).toContain(
				"a `begin` error → `begin` already rolled back its checkpoint and released the lock itself, so do NOT call `finish`",
			);
		}
	});

	it("does not list a dedup no-op among the finish fail cases", () => {
		for (const name of SWEEPS) {
			expect(promptText(name), name).not.toContain("`dedup_noop` short-circuit");
		}
	});
});

describe("the question path names no tool and takes the approval judgement", () => {
	const SKILLS_DIR = new URL("./skills/", import.meta.url);
	const skillText = (dir: string): string =>
		readFileSync(fileURLToPath(new URL(`${dir}/SKILL.md`, SKILLS_DIR)), "utf-8");
	const skillDirs = (): string[] =>
		readdirSync(fileURLToPath(SKILLS_DIR), { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort();

	const ROUTE =
		"If your environment gives you a tool for asking the user multiple-choice questions, ask with that tool.";
	const APPROVAL_PARTS = [
		"Anything else cancels:",
		"an answer that adds conditions",
		"the question closed without an answer",
	];
	const ASKING = [
		...["wiki-promote.md", "wiki-file.md", "wiki-ingest-docs.md", "wiki-ingest-sessions.md"].map((n) => ({
			name: n,
			text: () => promptText(n),
			approval: true,
		})),
		{ name: "skills/wiki-init/SKILL.md", text: () => skillText("wiki-init"), approval: false },
	];

	it('never names AskUserQuestion or uses the "no interactive question tool" wording, in any prompt or skill', () => {
		const all = [
			...EXPECTED_PROMPTS.map((n) => ({ name: n, text: promptText(n) })),
			...skillDirs().map((d) => ({ name: `skills/${d}/SKILL.md`, text: skillText(d) })),
		];
		expect(all.length).toBeGreaterThan(EXPECTED_PROMPTS.length);
		for (const { name, text } of all) {
			expect(text, name).not.toContain("AskUserQuestion");
			expect(flat(text), name).not.toContain("no interactive question tool");
		}
	});

	it("gives every asking file the route: the host's question tool if any, else the chat", () => {
		for (const { name, text } of ASKING) {
			expect(flat(text()), name).toContain(ROUTE);
		}
	});

	it("gives every approval-gated file the cancel-by-default judgement (D-A9)", () => {
		for (const { name, text, approval } of ASKING) {
			if (!approval) continue;
			for (const part of APPROVAL_PARTS) {
				expect(flat(text()), `${name}: ${part}`).toContain(part);
			}
		}
	});
});

describe("the transaction token (W7-b: the driver ties its verbs to the transaction's owner)", () => {
	const WRITE_BEARING = ["wiki-ingest-docs.md", "wiki-ingest-sessions.md", "wiki-file.md"];
	const HEADING = "## Transaction-residue rule — stop and report";
	const AGENTS_DIR = new URL("./agents/", import.meta.url);
	const agentText = (name: string): string =>
		readFileSync(fileURLToPath(new URL(name, AGENTS_DIR)), "utf-8").replace(/\r\n/g, "\n");

	const lines = (name: string): string[] => promptText(name).replace(/\r\n/g, "\n").split("\n");
	const driverLines = (name: string, verb: string): string[] =>
		lines(name).filter((l) => l.includes(`llmwiki-ingest" ingest ${verb} `));
	const residue = (name: string): string => {
		const text = promptText(name).replace(/\r\n/g, "\n");
		const start = text.indexOf(HEADING);
		const next = text.indexOf("\n## ", start + HEADING.length);
		return text.slice(start, next === -1 ? text.length : next);
	};

	it("puts --txn=<txn> on every plan-fanout and finish command line", () => {
		for (const name of WRITE_BEARING) {
			for (const verb of ["plan-fanout", "finish"]) {
				const found = driverLines(name, verb);
				expect(found.length, `${name}: no ${verb} command line`).toBeGreaterThan(0);
				for (const line of found) {
					expect(line, `${name}: ${verb}`).toContain(` --txn="<txn>"`);
				}
			}
		}
	});

	it("takes the token from the begin output of THAT item, never from disk", () => {
		for (const name of WRITE_BEARING) {
			const text = flat(promptText(name));
			expect(text, name).toMatch(/\*\*`txn`\*\* \(this (run|file|session)'s transaction token\)/);
			expect(text, name).toMatch(/Take the value from (THIS|THAT) ([a-z]+'s )?`begin`/);
			expect(text, name).toContain("never read it from `.llmwiki.txn` or `.llmwiki.lock`");
			expect(text, name).toContain("`txn` is `null` only when `dedup_noop` is `true`");
		}
		for (const name of ["wiki-ingest-docs.md", "wiki-ingest-sessions.md"]) {
			expect(flat(promptText(name)), name).toContain("never reuse the `txn` of an earlier");
		}
	});

	it("hands the token to every apply-worker dispatch", () => {
		for (const name of WRITE_BEARING) {
			const paragraph = promptText(name)
				.replace(/\r\n/g, "\n")
				.split(/\n\s*\n/)
				.find((p) => p.includes("Pass each apply-worker:"));
			expect(paragraph, `${name}: dispatch paragraph not found`).toBeDefined();
			expect(flat(paragraph!), name).toMatch(/\*\*`txn`\*\* \(the value from THIS (run|file|session|sid)'s `begin`/);
		}
	});

	it("lists txn among the apply-worker's inputs and forbids deriving it", () => {
		const text = agentText("wiki-ingest-apply.md");
		expect(text).toContain("- `txn` — the transaction token the orchestrator gave you, verbatim.");
		const plain = flat(text.replace(/^> ?/gm, ""));
		expect(plain).toContain(
			"do NOT change, guess, or derive it, and do NOT read it from `.llmwiki.txn` or `.llmwiki.lock`",
		);
		expect(plain).toContain("If the orchestrator gave you none, do not call `wiki_write`");
		expect(text).toContain("`lock ownership mismatch`");
	});

	it("keeps the old ownership claims out of every prompt", () => {
		for (const name of WRITE_BEARING) {
			const text = flat(promptText(name).replace(/^> ?/gm, ""));
			expect(text, name).not.toContain("so their tokens match and `finish fail` would roll that ingest back");
			expect(text, name).not.toContain("it checks only that the sidecar token and the lock token match");
			expect(text, name).not.toContain("(you thread no state)");
			expect(text, name).not.toContain("no transaction state ever threaded by");
			expect(text, name).not.toMatch(/to `begin` and the `success\|fail` outcome to `finish`\)/);
		}
	});

	it("words the operator recovery as two abort calls and states what the refusal covers", () => {
		for (const name of WRITE_BEARING) {
			const inside = residue(name);
			const abortLines = inside.split("\n").filter((l) => l.includes('llmwiki-ingest" ingest abort '));
			expect(abortLines.length, name).toBe(2);
			expect(abortLines[0], name).not.toContain("--txn");
			expect(abortLines[1], name).toContain(`--txn="<token printed by the first call>"`);
			const text = flat(inside);
			expect(text, name).toContain("this changes nothing: it exits 2 and prints the transaction's token");
			expect(text, name).toContain("(`plan-fanout`, `finish`, `apply-finish`, `ingest-apply`)");
			expect(text, name).toContain("`sweep-start` and `sweep-next` leave no such mark");
			expect(text, name).toContain("--not-running=<pid>");
			expect(text, name).toContain(
				"`abort` cannot tell whether a session that is between verbs or waiting for an answer will come back",
			);
		}
	});

	it("tells the orchestrator a lock-held begin leaves its item with no token to use", () => {
		for (const name of WRITE_BEARING) {
			const text = flat(residue(name));
			expect(text, name).toContain("this item has no `txn` of its own");
			expect(text, name).toContain("do NOT take any `txn` from disk");
		}
	});
});
