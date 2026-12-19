import { describe, expect, it } from "vitest";
import { promptInvokesSkill, rewriteProjectSkillInput } from "../src/skill-invocation.js";

const FILLER = (length: number) => "a".repeat(length);

describe("rewriteProjectSkillInput", () => {
	const rewritten: [string, string, { text: string; project: string; skill: string }][] = [
		[
			"a project prefix and /progress with an argument",
			"pj:demo /progress check",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"a project prefix and the /skill: form",
			"pj:demo /skill:progress check",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"leading whitespace",
			"  pj:demo /progress check",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		["no argument", "pj:demo /progress", { text: "/skill:progress", project: "demo", skill: "progress" }],
		[
			"the -y flag",
			"pj:demo /progress check -y",
			{ text: "/skill:progress check -y", project: "demo", skill: "progress" },
		],
		[
			"a project name with hyphen, digits and underscore",
			"pj:demo-project_2 /progress audit",
			{ text: "/skill:progress audit", project: "demo-project_2", skill: "progress" },
		],
		[
			"the none project",
			"pj:none /progress check",
			{ text: "/skill:progress check", project: "none", skill: "progress" },
		],
		[
			"mode after the project",
			"pj:demo mode:plan /progress check",
			{ text: "/skill:progress check mode:plan", project: "demo", skill: "progress" },
		],
		[
			"mode before the project",
			"mode:plan pj:demo /progress check",
			{ text: "/skill:progress check mode:plan", project: "demo", skill: "progress" },
		],
		[
			"role and mode kept in the order given",
			"role:dev pj:demo mode:plan /progress",
			{ text: "/skill:progress role:dev mode:plan", project: "demo", skill: "progress" },
		],
		[
			"a multi-line argument",
			"pj:demo /progress check\nsecond line",
			{ text: "/skill:progress check\nsecond line", project: "demo", skill: "progress" },
		],
		[
			"an argument that starts on the next line",
			"pj:demo /progress\ncheck",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"the pj-rules skill",
			"pj:demo /pj-rules show",
			{ text: "/skill:pj-rules show", project: "demo", skill: "pj-rules" },
		],
		[
			"the /skill: form of pj-rules",
			"pj:demo /skill:pj-rules",
			{ text: "/skill:pj-rules", project: "demo", skill: "pj-rules" },
		],
		[
			"a project after the /progress argument",
			"/progress check pj:demo",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"a project after the /skill:progress argument",
			"/skill:progress check pj:demo",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"a project after the /pj-rules argument",
			"/pj-rules show pj:demo",
			{ text: "/skill:pj-rules show", project: "demo", skill: "pj-rules" },
		],
		[
			"a project after the /skill:pj-rules argument",
			"/skill:pj-rules show pj:demo",
			{ text: "/skill:pj-rules show", project: "demo", skill: "pj-rules" },
		],
		[
			"a project in the middle of the argument",
			"/progress pj:demo check",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"a project between a sentence and a flag",
			"/progress Xを完了にして pj:demo -y",
			{ text: "/skill:progress Xを完了にして -y", project: "demo", skill: "progress" },
		],
		[
			"a project followed by an argument mode",
			"/progress check pj:demo mode:plan",
			{ text: "/skill:progress check mode:plan", project: "demo", skill: "progress" },
		],
		[
			"a leading mode and a project after the argument",
			"mode:plan /progress check pj:demo",
			{ text: "/skill:progress check mode:plan", project: "demo", skill: "progress" },
		],
		[
			"the same project before and after the command",
			"pj:demo /progress check pj:demo",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"the same project twice before the command",
			"pj:demo pj:demo /progress check",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"the same project twice after the command",
			"/progress check pj:demo pj:demo",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"a project on the second line",
			"/progress check\npj:demo",
			{ text: "/skill:progress check", project: "demo", skill: "progress" },
		],
		[
			"the none project after the command",
			"/progress check pj:none",
			{ text: "/skill:progress check", project: "none", skill: "progress" },
		],
		[
			"a pj-rules rule text followed by a project",
			"/pj-rules add 「foo」というルール pj:demo",
			{ text: "/skill:pj-rules add 「foo」というルール", project: "demo", skill: "pj-rules" },
		],
		[
			"a project token inside double quotes that is its own word",
			'/progress add "use pj:demo here"',
			{ text: '/skill:progress add "use here"', project: "demo", skill: "progress" },
		],
		[
			"a project that starts at the last character inside the window",
			`/progress ${FILLER(488)} pj:demo`,
			{ text: `/skill:progress ${FILLER(488)}`, project: "demo", skill: "progress" },
		],
		[
			"a project after a code span that does not contain it",
			"/progress `x` check pj:demo",
			{ text: "/skill:progress `x` check", project: "demo", skill: "progress" },
		],
		[
			"a project token that is its own word inside a code span",
			"/progress check `use pj:demo here`",
			{ text: "/skill:progress check `use here`", project: "demo", skill: "progress" },
		],
		[
			"a project inside a fence",
			"/progress check\n```\npj:demo\n```",
			{ text: "/skill:progress check\n```\n\n```", project: "demo", skill: "progress" },
		],
	];

	it.each(rewritten)("rewrites %s", (_label, input, expected) => {
		expect(rewriteProjectSkillInput(input)).toEqual(expected);
	});

	const untouched: [string, string][] = [
		["a discovery project", "pj:? /progress check"],
		["a task file reference", "pj:demo @_projects/demo/tasks/1_in_progress/t.md"],
		["a slash command without a project", "/progress check"],
		["a project prefix without a skill", "pj:demo hello"],
		["two project prefixes", "pj:a pj:b /progress check"],
		["a longer command name", "pj:demo /progressive check"],
		["a longer skill name in the /skill: form", "pj:demo /skill:progressive"],
		["a command followed by a path separator", "pj:demo /progress/check"],
		["a command name with a suffix", "pj:demo /progress-extra"],
		["another skill", "pj:demo /other check"],
		["a mode without a project", "mode:plan /progress check"],
		["words before the project prefix", "hello pj:demo /progress check"],
		["an empty project value", "pj: /progress check"],
		["empty input", ""],
		["a discovery project after the command", "/progress check pj:?"],
		["a discovery project after a project prefix", "pj:demo /progress check pj:?"],
		["two different projects after the command", "/progress check pj:a pj:b"],
		["a project before and a different one after the command", "pj:a /progress check pj:b"],
		["a project token wrapped in backticks", "/progress check `pj:demo`"],
		["a project token wrapped in double quotes", '/progress check "pj:demo"'],
		["a project token followed by a quote", '/progress check pj:demo"'],
		["a project token followed by punctuation", "/progress check pj:demo."],
		["a project token glued to a preceding character", "/progress check xpj:demo"],
		["an empty project value after the command", "/progress check pj:"],
		["a project that starts at the first character outside the window", `/progress ${FILLER(489)} pj:demo`],
		["a project far outside the window", `/progress ${FILLER(900)} pj:demo`],
		["a longer command name with a trailing project", "/progressive check pj:demo"],
		["another command with a trailing project", "/other check pj:demo"],
		["a plugin-namespaced command with a trailing project", "/taskflow:progress check pj:demo"],
		["words before the command with a trailing project", "hello /progress check pj:demo"],
		["the /skill: form without a project", "/skill:progress check"],
		["the pj-rules command without a project", "/pj-rules show"],
		["a mode in the argument without a project", "/progress check mode:plan"],
	];

	it.each(untouched)("leaves %s unchanged", (_label, input) => {
		expect(rewriteProjectSkillInput(input)).toBeUndefined();
	});
});

describe("promptInvokesSkill", () => {
	it("is true for an expanded skill block of that skill", () => {
		expect(promptInvokesSkill('<skill name="progress" location="/path/to/SKILL.md">\nbody\n</skill>', "progress")).toBe(
			true,
		);
	});

	it("is true for an expanded block followed by arguments", () => {
		expect(promptInvokesSkill('<skill name="progress" location="/p">\nbody\n</skill>\n\ncheck', "progress")).toBe(true);
	});

	it("is true for an unexpanded /skill: command", () => {
		expect(promptInvokesSkill("/skill:progress check", "progress")).toBe(true);
		expect(promptInvokesSkill("/skill:progress", "progress")).toBe(true);
	});

	it("is false for the block of another skill", () => {
		expect(promptInvokesSkill('<skill name="pj-rules" location="/p">\nbody\n</skill>', "progress")).toBe(false);
	});

	it("is false for a skill name that only starts with the given name", () => {
		expect(promptInvokesSkill('<skill name="progress-x" location="/p">\nbody\n</skill>', "progress")).toBe(false);
		expect(promptInvokesSkill("/skill:progressive check", "progress")).toBe(false);
	});

	it("is false for plain text and for a block that does not start the prompt", () => {
		expect(promptInvokesSkill("hello", "progress")).toBe(false);
		expect(promptInvokesSkill('pj:demo <skill name="progress" location="/p">\nbody\n</skill>', "progress")).toBe(false);
	});
});
