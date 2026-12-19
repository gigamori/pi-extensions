import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf-8");
const prompt = (name: string): string => read(`./prompts/${name}`);
const agent = (name: string): string => read(`./agents/${name}`);
const flat = (s: string): string => s.replace(/\s+/g, " ");

const QUERY_SKILL = read("./skills/wiki-query/SKILL.md");
const WRITE_BEARING = ["wiki-file.md", "wiki-ingest-docs.md", "wiki-ingest-sessions.md"];

describe("wiki-query describes the content search the vendored verb performs", () => {
	it("shows the block shape the verb prints", () => {
		expect(QUERY_SKILL).toContain("<tier> <rel_path>");
		expect(QUERY_SKILL).toContain("matched <m>/<n>: <term>, <term>");
		expect(QUERY_SKILL).toContain("L<line> [<section heading>]: <matching line>");
	});

	it("no longer says the default backend returns every page or ignores the query", () => {
		const text = flat(QUERY_SKILL);
		expect(text).not.toMatch(/FULL page set/i);
		expect(text).not.toMatch(/accepted but not used/i);
		expect(text).not.toContain("Read `index.md` and the returned pages");
	});

	it("tells the model what to do with no match and with a query that has no searchable word", () => {
		const text = flat(QUERY_SKILL);
		expect(text).toContain("[search] no page matched");
		expect(text).toMatch(/exits 64/);
	});

	it("names the one lookup and rules out grep and guessed page names", () => {
		const text = flat(QUERY_SKILL);
		expect(text).toContain("Look the wiki up with the `search` verb and with nothing else");
		expect(text).toMatch(/do not grep/);
		expect(text).toMatch(/guessing their names/);
	});

	it("tells the model to show the date of a dated statement it relies on", () => {
		expect(flat(QUERY_SKILL)).toContain("When you rely on a dated statement, show its date.");
	});
});

describe("wiki-query routes a refused filing without retrying it before the user chose", () => {
	const text = flat(QUERY_SKILL);

	it("names both refusals and says they are not retried", () => {
		expect(text).toContain("`REJECTED exists` and `REJECTED page_frontmatter`");
		expect(text).toContain("ask the user first");
	});

	it("says what the user can choose after an existing page was found", () => {
		expect(text).toContain("save it under another page name they give");
		expect(text).toContain("`/wiki-file --last=<N>`");
		expect(text).toContain("Do not run `file` again on your own.");
	});

	it("keeps the retry from the body-file step for the other failures", () => {
		expect(text).toContain("retry from Step 3a");
	});

	it("keeps the filing directive tag", () => {
		expect(QUERY_SKILL).toContain("[llm-wiki:file]");
	});
});

describe("wiki-query asks before filing content it had to produce, whatever write_mode says", () => {
	const text = flat(QUERY_SKILL);

	it("separates an answer already shown from content to be produced", () => {
		expect(text).toContain("**An answer already shown.**");
		expect(text).toContain("**Content you have to produce.**");
		expect(text).toContain("never on `write_mode`");
	});

	it("cancels on anything but an explicit approval and never retries a cancel", () => {
		expect(text).toContain("Anything else cancels");
		expect(text).toContain("do not re-ask or retry around it");
	});
});

describe("/wiki-file takes a range and shows Stage1 the turns again on request", () => {
	const text = flat(prompt("wiki-file.md"));
	const raw = prompt("wiki-file.md");

	it("advertises the range flags and the refile flag in its usage line", () => {
		expect(raw).toContain(
			"Usage `/wiki-file [--last=<N> | --whole-session] [--refile] [--root <path>] [narrowing text]`.",
		);
	});

	it("defaults to the last exchange and passes the window to begin", () => {
		expect(text).toContain("no range flag → `<exchanges>` is `1`");
		expect(raw).toMatch(
			/ingest begin "<wiki root>" "<session_id>" --kind=fe_pi_log --cutoff=last-user --exchanges="<exchanges>"/,
		);
	});

	it("rejects --last together with --whole-session before anything is locked", () => {
		expect(text).toContain("they exclude each other");
		expect(text).toContain("nothing was locked or written");
	});

	it("keeps --refile out of the command lines and passes it bare", () => {
		const lines = raw.split("\n").filter((l) => l.includes("ingest begin"));
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) expect(line).not.toContain("--refile");
		expect(text).toContain("never as `--refile=...`");
	});

	it("asks the whole-session confirmation whatever write_mode resolves to, before begin", () => {
		expect(text).toContain("never on `--whole-session`");
		expect(text).toContain("`write_mode=implicit` does not skip it");
		expect(text).toContain("Ask BEFORE `begin`, not after.");
	});

	it("passes the catalog path to Stage1 and reads the empty plan as a zero-page commit", () => {
		expect(text).toContain("Pass `catalog_path` from `begin`'s JSON too.");
		expect(text).toContain('If `plan-fanout` returns `"clusters": []`');
		expect(text).toContain("`0 pages (turns recorded as filed)`");
	});

	it("reports the history lines the engine carried forward", () => {
		expect(text).toContain("`CARRIED history <page> <n> of <m>`");
		expect(text).toContain("`## Earlier dated lines`");
	});

	it("never asks a question while a transaction is open", () => {
		expect(text).toContain("do NOT stall with a transaction open");
		expect(text).not.toContain("Step 3a");
	});
});

describe("the sessions sweep takes write_mode from the plan and confirms a refile once", () => {
	const text = flat(prompt("wiki-ingest-sessions.md"));

	it("reads write_mode from session-plan and lets an override win", () => {
		expect(text).toContain('"write_mode": <str>');
		expect(text).toContain("Step 0 parsed a `write_mode=...` override");
		expect(text).toContain("which takes priority");
	});

	it("does not guess a value when session-plan fails", () => {
		expect(text).toContain("do not guess `explicit`");
	});

	it("accepts --refile bare and asks once before any lock, whatever write_mode says", () => {
		expect(text).toContain("`--refile` — OPTIONAL bare flag");
		expect(text).toContain("whatever `write_mode` is");
		expect(text).toContain("`Yes, show them again`");
	});

	it("passes each session its own catalog path to Stage1", () => {
		expect(text).toContain("never reuse an earlier sid's path");
	});

	it("lists carried history lines again with their session after the summary", () => {
		expect(text).toContain("sid <sid>: CARRIED history <page> <n> of <m>");
	});
});

describe("the docs ingest reads write_mode before its first begin and passes the catalog", () => {
	const text = flat(prompt("wiki-ingest-docs.md"));

	it("gets write_mode from the arguments, else from declare", () => {
		expect(text).toContain("**Get `write_mode` before the first `begin`.**");
		expect(text).toContain("run the driver's read-only `declare` verb");
		expect(text).toContain("a value read here is not an override");
	});

	it("offers no per-file preview and says why", () => {
		expect(text).toContain("Per-file confirmation is deliberately NOT offered.");
		expect(text).toContain("would hold `.llmwiki.lock` across the wait for an answer");
	});

	it("passes the catalog path to Stage1 and refuses every .jsonl without a plain-text retry", () => {
		expect(text).toContain("Capture **`catalog_path`** too");
		expect(text).toContain("refuses every `.jsonl` file");
	});
});

describe("every write-bearing command passes the wiki root to Stage2 and keeps the closing verbs", () => {
	it("names the existing-page read of the worker's own cluster", () => {
		for (const name of WRITE_BEARING) {
			const text = flat(prompt(name));
			expect(text, name).toMatch(/[Rr]eads? the existing page/);
			expect(text, name).toMatch(/only the pages? of (its|their) own cluster/);
			expect(text, name).toContain("whatever its `op` says");
		}
	});

	it("reports CARRIED history lines the worker hands back", () => {
		for (const name of WRITE_BEARING) {
			expect(flat(prompt(name)), name).toContain("CARRIED history");
		}
	});

	it("dispatches no Stage2 worker for an empty plan", () => {
		for (const name of WRITE_BEARING) {
			expect(flat(prompt(name)), name).toContain("`clusters` is `[]`");
		}
	});
});

describe("the Stage1 agent writes articles and reads the catalog", () => {
	const text = flat(agent("wiki-ingest-extract.md"));

	it("holds the section the wiki schema's transcript entry points at", () => {
		const schema = flat(read("../templates/SCHEMA.md"));
		const heading = /\(agents\/wiki-ingest-extract\.md, "([^"]+)"\)/.exec(schema)?.[1];
		expect(heading).toBeTruthy();
		expect(agent("wiki-ingest-extract.md")).toContain(`## ${heading} (plugin-owned)`);
	});

	it("reads catalog_path and proposes an update for a subject the wiki covers", () => {
		expect(text).toContain("`catalog_path`");
		expect(text).toContain("propose `op: update` for it instead of a new page");
	});

	it("requires a title and a summary on every edit", () => {
		expect(text).toContain('"title": "<page title>"');
		expect(text).toContain('"summary": "<one sentence: what this page records>"');
	});

	it("keeps the four fixed conditions and the approval rule for a Pi transcript", () => {
		expect(text).toContain("These hold whatever the content seems to call for:");
		expect(text).toContain("only the person's own words can approve");
		expect(text).toContain("Make no page about the conversation itself");
		expect(text).toContain("State the `raw_rel_path` of the source in plain prose");
	});
});

describe("the Stage2 agent keeps dated lines and returns the carried-history notes", () => {
	const text = flat(agent("wiki-ingest-apply.md"));

	it("reads the existing page of its own cluster and updates it whatever op says", () => {
		expect(text).toContain("Read `<wiki root>/<rel_path>` — only your own cluster's paths");
		expect(text).toContain("whatever its `op` says");
	});

	it("copies dated lines exactly and says what the engine adds back", () => {
		expect(text).toContain("copy a line that starts with a date");
		expect(text).toContain("`## Earlier dated lines`");
	});

	it("returns the CARRIED history lines verbatim", () => {
		expect(text).toContain("`CARRIED history <rel_path> <n> of <m>`");
		expect(text).toContain("`CARRIED history …` lines `wiki_write` returned (verbatim");
	});

	it("routes the two new gates back to the orchestrator", () => {
		expect(text).toContain("`page_frontmatter` / `transaction_metadata`");
	});
});

describe("the lint agent words a decision the way the article rules write it", () => {
	const text = flat(agent("wiki-lint.md"));

	it("describes a decision as a dated statement or a dated line", () => {
		expect(text).toContain('such as "(decided 2026-08-04)"');
		expect(text).toContain("`- YYYY-MM-DD: `");
	});

	it("does not treat a floor flag alone as proof of an unapproved decision", () => {
		expect(text).toContain("does not show that a decision was unapproved");
	});
});

describe("shipped command blocks are plain programs", () => {
	function bashBlocks(file: string): string[] {
		return [...file.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
	}

	const files: Array<[string, string]> = [
		...readdirSync(fileURLToPath(new URL("./prompts/", import.meta.url)))
			.filter((f) => f.endsWith(".md"))
			.map((f): [string, string] => [`prompts/${f}`, prompt(f)]),
		...readdirSync(fileURLToPath(new URL("./skills/", import.meta.url))).map((d): [string, string] => [
			`skills/${d}`,
			read(`./skills/${d}/SKILL.md`),
		]),
		...readdirSync(fileURLToPath(new URL("./agents/", import.meta.url)))
			.filter((f) => f.endsWith(".md"))
			.map((f): [string, string] => [`agents/${f}`, agent(f)]),
	];

	it("uses no shell variable, command substitution or brace group in a bash block", () => {
		for (const [name, body] of files) {
			for (const block of bashBlocks(body)) {
				expect(block, name).not.toMatch(/\$\{|\$\(|(^|\s)\{\s/);
			}
		}
	});
});
