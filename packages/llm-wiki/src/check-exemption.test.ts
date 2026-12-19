import { beforeAll, describe, expect, it } from "vitest";
import {
	classify,
	exemptionRejection,
	initParser,
	isExemptText,
	PLACEHOLDER_KINDS,
	parseForExemption,
	REPRESENTATIVE_VALUES,
	scanCorpus,
	substitutePlaceholders,
} from "../scripts/check-exemption-charset.ts";

beforeAll(async () => {
	await initParser();
});

const P = '"C:/Users/user/pi-studio/dist/node_modules/@gigamori/pi-llm-wiki/bin/llmwiki"';

describe("shipped commands", () => {
	const expected = [
		{
			file: "src/agents/wiki-lint.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" lint "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch "<wiki root>" "<session_id>" --kind=fe_pi_log',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<session_id>" --kind=fe_pi_log --cutoff=last-user --exchanges="<exchanges>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<session_id>" --kind=fe_pi_log --cutoff=last-user --turns="<turns path>" --out_dir="<out dir>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch-cleanup "<out dir>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-file.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>" --txn="<token printed by the first call>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest enumerate "<wiki root>" "<glob>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" declare "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<source>" --doc_type="<doc_type>" --external="<external>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-ingest-docs.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>" --txn="<token printed by the first call>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>" --sid "<session_id>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest session-plan "<wiki root>" --kind=fe_pi_log --pj="<pj name>" --sid="<session-set sid>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch "<wiki root>" "<sid 1>" "<sid 2>" "<...one quoted sid per session, in order...>" --kind=fe_pi_log',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest project-batch-cleanup "<out dir>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest begin "<wiki root>" "<source>" --kind=fe_pi_log --turns="<turns path>" --out_dir="<out dir>" --doc_type="<doc_type>" --write_mode="<write_mode>" --apply_fanout_k="<apply_fanout_k>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest plan-fanout "<wiki root>" "<stage1 blob path>" --txn="<txn>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest finish "<wiki root>" "<outcome>" --txn="<txn>" --title="<title>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-ingest-sessions.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki-ingest" ingest abort "<wiki root>" --txn="<token printed by the first call>"',
		},
		{
			file: "src/prompts/wiki-lint.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"',
		},
		{
			file: "src/prompts/wiki-lint.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" lint "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-lint.md",
			exempt: false,
			command:
				"printf '%s' '<the JSON array from the ---CANDIDATES--- block>' | uv run --script \"<llmwiki_bin_dir>/llmwiki\" floor-check",
		},
		{
			file: "src/prompts/wiki-promote.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"',
		},
		{
			file: "src/prompts/wiki-promote.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" declare "<wiki root>"',
		},
		{
			file: "src/prompts/wiki-promote.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" promote-check "<wiki root>" "<derived rel path>"',
		},
		{
			file: "src/prompts/wiki-promote.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki" promote "<wiki root>" "<derived rel path>" "<log title>"',
		},
		{
			file: "src/prompts/wiki-reindex.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"',
		},
		{
			file: "src/prompts/wiki-reindex.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" reindex "<wiki root>"',
		},
		{
			file: "src/skills/wiki-query/SKILL.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"',
		},
		{
			file: "src/skills/wiki-query/SKILL.md",
			exempt: true,
			command: 'uv run --script "<llmwiki_bin_dir>/llmwiki" search "<wiki root>" --q "<distinctive words>"',
		},
		{
			file: "src/skills/wiki-query/SKILL.md",
			exempt: true,
			command:
				'uv run --script "<llmwiki_bin_dir>/llmwiki" file "<wiki root>" "wiki/derived/<page>.md" "<title>" --content-file "<the llmwiki-body-... path>"',
		},
		{
			file: "src/skills/wiki-view/SKILL.md",
			exempt: false,
			command:
				'nohup uv run --script "<llmwiki_bin_dir>/llmwiki-view" view --serve --sid "<session_id>" > .llm-wiki-view.log 2>&1 &',
		},
	];

	it("classifies every shipped invocation as the table says", async () => {
		const { findings } = await scanCorpus();
		const actual = findings.map((f) => ({ file: f.file, exempt: f.rejection === null, command: f.command }));
		const key = (e: { file: string; command: string }) => `${e.file}\u0000${e.command}`;
		const sort = <T extends { file: string; command: string }>(a: T[]) =>
			[...a].sort((x, y) => key(x).localeCompare(key(y)));
		expect(sort(actual)).toEqual(sort(expected));
	});

	it("declares every non-exempt shipped invocation", async () => {
		const { findings } = await scanCorpus();
		const undeclared = findings.filter((f) => f.rejection !== null && f.declaredReason === undefined);
		expect(undeclared).toEqual([]);
	});

	it("exempts the enumerate line once its glob placeholder holds a glob", async () => {
		const { findings } = await scanCorpus();
		const enumerate = findings.filter((f) => f.command.includes("ingest enumerate"));
		expect(enumerate).toHaveLength(1);
		expect(enumerate[0]?.substituted.endsWith('"*.md"')).toBe(true);
		expect(enumerate[0]?.rejection).toBeNull();
	});
});

describe("exemption predicate", () => {
	it.each([
		["a plain invocation", `uv run --script ${P} lint "C:/w"`],
		["a quoted glob argument", `uv run --script ${P} ingest enumerate "./docs" "*.md"`],
		["a quoted Japanese argument", `uv run --script ${P} promote "C:/w" "設計・実装「第2版」"`],
		["unquoted literal arguments", `uv run --script ${P} ingest abort --kind=fe_pi_log 3`],
		["an escaped quote that ends the path string", 'uv run --script "C:\\install\\bin\\llmwiki\\" x.py"'],
		["leading spaces", `   uv run --script ${P} lint "C:/w"`],
	])("exempts %s", (_label, input) => {
		expect(exemptionRejection(input, parseForExemption(input))).toBeNull();
	});

	it("reads an escaped quote at the end of the path string as part of the path", () => {
		const result = parseForExemption('uv run --script "C:\\install\\bin\\llmwiki\\" x.py"');
		expect(result.commands[0]?.args[2]?.value).toBe('C:\\install\\bin\\llmwiki" x.py');
	});

	it.each([
		["an unquoted glob", `uv run --script ${P} ingest enumerate "./docs" *.md`, /not literal/],
		["an unquoted brace", `uv run --script ${P} lint {a,b}`, /not literal/],
		["an unquoted tilde", `uv run --script ${P} lint ~/w`, /not literal/],
		["a variable", `uv run --script ${P} lint "$HOME"`, /not literal/],
		["a command substitution", `uv run --script ${P} lint "$(id)"`, /not literal|more than one command/],
		["an and-list", `uv run --script ${P} lint "C:/w" && rm -rf x`, /top level is \[list\]/],
		["a pipe", `uv run --script ${P} lint "C:/w" | cat`, /top level is \[pipeline\]/],
		["a trailing ampersand", `uv run --script ${P} lint "C:/w" &`, /trailing `&`/],
		["a redirect", `uv run --script ${P} lint "C:/w" > out.log`, /top level is \[redirected_statement\]/],
		["an assignment", `X=1 uv run --script ${P} lint "C:/w"`, /variable assignment/],
		["a comment", `uv run --script ${P} lint "C:/w" # note`, /top level is \[command, comment\]/],
		["a second line", `uv run --script ${P} lint "C:/w"\necho x`, /code point: U\+000A/],
		["an ideographic space", `uv run --script ${P} promote "C:/w" "a\u3000b"`, /code point: U\+3000/],
		["a bidi override", `uv run --script ${P} promote "C:/w" "a\u202Eb"`, /code point: U\+202E/],
		["an unclosed quote", `uv run --script ${P} lint "C:/w`, /parse: status error/],
		["a single-quoted path", "uv run --script 'C:/x/llmwiki' lint", /not a single double-quoted/],
		["an unquoted path", "uv run --script C:/x/llmwiki lint", /not a single double-quoted/],
		["text glued to the path string", `uv run --script ${P}x lint`, /not a single double-quoted/],
		["a token between run and --script", `uv run -q --script ${P} lint`, /second argument/],
		["an uppercase command", `UV RUN --script ${P} lint`, /literal `uv`/],
		["another program", `rm -rf src ${P}`, /literal `uv`/],
	])("rejects %s", (_label, input, reason) => {
		expect(exemptionRejection(input, parseForExemption(input))).toMatch(reason);
	});
});

describe("placeholders", () => {
	it("has a representative value for every listed placeholder", () => {
		for (const kind of Object.values(PLACEHOLDER_KINDS)) {
			expect(REPRESENTATIVE_VALUES[kind]).toBeTruthy();
		}
	});

	it("substitutes a glob placeholder with a value that holds a glob character", () => {
		expect(substitutePlaceholders('"<glob>"').command).toBe('"*.md"');
	});

	it("makes a command with an unlisted placeholder non-exempt", () => {
		const result = classify(`uv run --script ${P} lint "<new placeholder>"`);
		expect(result.rejection).toMatch(/<new placeholder> has no entry in PLACEHOLDER_KINDS/);
	});

	it("exempts an unreplaced placeholder inside double quotes", () => {
		expect(isExemptText(`uv run --script ${P} lint "<wiki root>"`)).toBe(true);
	});

	it("does not exempt an unreplaced placeholder without quotes", () => {
		expect(isExemptText(`uv run --script ${P} lint <wiki_root>`)).toBe(false);
	});
});
