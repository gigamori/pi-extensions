import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const AGENTS_DIR = new URL("./agents/", import.meta.url);

function loadAgent(name: string): { frontmatter: string; body: string } {
	const path = fileURLToPath(new URL(name, AGENTS_DIR));
	const text = readFileSync(path, "utf-8");
	const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
	if (!m) throw new Error(`${name}: missing frontmatter block`);
	return { frontmatter: m[1]!, body: m[2]! };
}

function parseTools(frontmatter: string, name: string): Set<string> {
	for (const line of frontmatter.split(/\r?\n/)) {
		if (line.startsWith("tools:")) {
			return new Set(
				line
					.slice("tools:".length)
					.split(",")
					.map((t) => t.trim().toLowerCase())
					.filter((t) => t.length > 0),
			);
		}
	}
	throw new Error(`${name}: no tools: line in frontmatter`);
}

function sorted(s: Set<string>): string[] {
	return [...s].sort();
}

describe("wiki agent tool contract (pi-native; supersedes CC test_agents_tool_contract.py)", () => {
	it("wiki-ingest-extract: tools == {read, grep}, no write-capable tool, no ```bash fence", () => {
		const { frontmatter, body } = loadAgent("wiki-ingest-extract.md");
		const tools = parseTools(frontmatter, "wiki-ingest-extract.md");
		expect(sorted(tools)).toEqual(["grep", "read"]);
		for (const w of ["write", "edit", "bash", "wiki_write"]) {
			expect(tools.has(w)).toBe(false);
		}
		expect(body).not.toContain("```bash");
	});

	it("wiki-ingest-apply: tools == {read, wiki_write}, no bash/generic write/edit, no ```bash fence", () => {
		const { frontmatter, body } = loadAgent("wiki-ingest-apply.md");
		const tools = parseTools(frontmatter, "wiki-ingest-apply.md");
		expect(sorted(tools), "wiki_write is the only sanctioned write channel for this agent").toEqual([
			"read",
			"wiki_write",
		]);
		for (const w of ["bash", "write", "edit"]) {
			expect(tools.has(w)).toBe(false);
		}
		expect(body).not.toContain("```bash");
	});

	it("wiki-lint: tools == {read}, no write-capable tool, no ```bash fence", () => {
		const { frontmatter, body } = loadAgent("wiki-lint.md");
		const tools = parseTools(frontmatter, "wiki-lint.md");
		expect(sorted(tools)).toEqual(["read"]);
		for (const w of ["write", "edit", "bash", "wiki_write"]) {
			expect(tools.has(w)).toBe(false);
		}
		expect(body).not.toContain("```bash");
	});
});
