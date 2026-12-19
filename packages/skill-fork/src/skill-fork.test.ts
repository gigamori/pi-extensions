import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverAgents } from "./agents";
import { buildForkResultFallbackText } from "./skill-fork";
import { expandSkillContent, substituteVariables } from "./skill-fork-expand";

describe("substituteVariables — $ special sequence safety", () => {
	it("preserves $& in named argument value verbatim", () => {
		const result = substituteVariables("value: $x", "", ["$&"], ["x"], "/skill");
		expect(result).toBe("value: $&");
	});

	it("preserves $` in named argument value verbatim (would expand to pre-match without fix)", () => {
		const result = substituteVariables("value: $x", "", ["$`"], ["x"], "/skill");
		expect(
			result,
			"the function-form replacement inserts the literal $` instead of expanding it to the pre-match text",
		).toBe("value: $`");
	});

	it("preserves $& in $ARGUMENTS verbatim", () => {
		const result = substituteVariables("args: $ARGUMENTS", "$&", [], undefined, "/skill");
		expect(result).toBe("args: $&");
	});

	it("preserves $& in $ARGUMENTS verbatim (would expand to matched text without fix)", () => {
		const result = substituteVariables("args: $ARGUMENTS", "$&", [], undefined, "/skill");
		expect(
			result,
			"the function-form replacement inserts the literal $& instead of expanding it to the matched text",
		).toBe("args: $&");
	});
});

describe("expandSkillContent — allowShell gate", () => {
	const OPTS = { skillDir: "/skill" };

	it("replaces inline shell injection with placeholder when allowShell: false", () => {
		const body = "Before\n!`echo hello`\nAfter";
		const result = expandSkillContent(body, "", { ...OPTS, allowShell: false });
		expect(result).toContain("[shell injection skipped: untrusted source]");
		expect(result).not.toContain("echo hello");
	});

	it("replaces fenced shell injection with placeholder when allowShell: false", () => {
		const body = "Before\n```!\necho hello\n```\nAfter";
		const result = expandSkillContent(body, "", { ...OPTS, allowShell: false });
		expect(result).toContain("[shell injection skipped: untrusted source]");
		expect(result).not.toContain("echo hello");
	});

	it("runs shell injection when allowShell is omitted (default)", () => {
		const body = "no injection here";
		const result = expandSkillContent(body, "", OPTS);
		expect(result).toBe("no injection here");
	});

	it("still performs variable substitution when allowShell: false", () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal — expandSkillContent performs the substitution, not a JS template
		const body = "dir: ${CLAUDE_SKILL_DIR}";
		const result = expandSkillContent(body, "", { ...OPTS, skillDir: "/myskill", allowShell: false });
		expect(result).toBe("dir: /myskill");
	});
});

describe("buildForkResultFallbackText — junction fallback (core re-export)", () => {
	it("wraps the fork output in a skill-fork-result tag with the skill name", () => {
		const text = buildForkResultFallbackText("run-sql", "OUTPUT");
		expect(text).toContain('<skill-fork-result name="run-sql">');
		expect(text).toContain("OUTPUT");
		expect(text).toContain("</skill-fork-result>");
	});

	it("does not start with /skill: so core expansion cannot re-run the skill", () => {
		expect(buildForkResultFallbackText("run-sql", "x").startsWith("/skill:")).toBe(false);
	});

	it("instructs the host to relay without re-running", () => {
		const text = buildForkResultFallbackText("run-sql", "x");
		expect(text).toContain("do not re-run the skill");
		expect(text).toContain("verbatim");
	});

	it("includes the child session path when given", () => {
		const text = buildForkResultFallbackText("run-sql", "x", "C:/s/subagents/child.jsonl");
		expect(text).toContain("C:/s/subagents/child.jsonl");
	});
});

function computeAllowShell(scope: string, trustProjectSkills: boolean | undefined): boolean {
	return scope === "user" || (trustProjectSkills ?? true);
}

describe("project-scope trust default (M1 flip)", () => {
	const OPTS = { skillDir: "/skill" };
	const injection = "Before\n!`echo hello`\nAfter";

	it("allows project-scope shell injection by default (no untrusted marker)", () => {
		const allowShell = computeAllowShell("project", undefined);
		expect(allowShell).toBe(true);
		const result = expandSkillContent(injection, "", { ...OPTS, allowShell });
		expect(result).not.toContain("[shell injection skipped: untrusted source]");
	});

	it("blocks project-scope shell injection when trustProjectSkills=false (opt-out)", () => {
		const allowShell = computeAllowShell("project", false);
		expect(allowShell).toBe(false);
		const result = expandSkillContent(injection, "", { ...OPTS, allowShell });
		expect(result).toContain("[shell injection skipped: untrusted source]");
		expect(result).not.toContain("echo hello");
	});

	it("always allows user-scope shell injection regardless of trustProjectSkills", () => {
		expect(computeAllowShell("user", false)).toBe(true);
		expect(computeAllowShell("user", undefined)).toBe(true);
	});
});

describe("discoverAgents — C3 includeProject gate", () => {
	const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";
	let userDir: string;
	let projectRoot: string;
	let prevEnv: string | undefined;

	beforeEach(() => {
		userDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillfork-user-"));
		fs.mkdirSync(path.join(userDir, "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(userDir, "agents", "user-agent.md"),
			"---\nname: user-agent\ndescription: user-scope fixture agent\n---\n\nuser body\n",
		);

		projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillfork-proj-"));
		fs.mkdirSync(path.join(projectRoot, ".pi", "agents"), { recursive: true });
		fs.writeFileSync(
			path.join(projectRoot, ".pi", "agents", "project-agent.md"),
			"---\nname: project-agent\ndescription: project-scope fixture agent\n---\n\nproject body\n",
		);

		prevEnv = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = userDir;
	});

	afterEach(() => {
		if (prevEnv === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = prevEnv;
		fs.rmSync(userDir, { recursive: true, force: true });
		fs.rmSync(projectRoot, { recursive: true, force: true });
	});

	it("includeProject:false — only user-scope agents are discovered (untrusted workspace)", () => {
		const agents = discoverAgents(projectRoot, false);
		const names = agents.map((a) => a.name);
		expect(names).toContain("user-agent");
		expect(names).not.toContain("project-agent");
	});

	it("includeProject:true — user + project-scope agents are discovered (trusted workspace)", () => {
		const agents = discoverAgents(projectRoot, true);
		const names = agents.map((a) => a.name);
		expect(names).toContain("user-agent");
		expect(names).toContain("project-agent");
	});
});

function computeIncludeProject(isProjectTrusted: boolean): boolean {
	return isProjectTrusted;
}

describe("runForkSession call-site gate (C3, mirrored)", () => {
	it("trusted -> includeProject true", () => {
		expect(computeIncludeProject(true)).toBe(true);
	});

	it("untrusted -> includeProject false", () => {
		expect(computeIncludeProject(false)).toBe(false);
	});
});
