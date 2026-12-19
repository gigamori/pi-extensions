import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForkableSkillRegistry } from "../src/skill-fork-registry.js";

let agentDir: string;
let savedEnv: string | undefined;

function writeSkill(name: string, frontmatter: string): void {
	const dir = path.join(agentDir, "skills", name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n${frontmatter}---\nBody.\n`);
}

beforeAll(() => {
	agentDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-registry-")));
	savedEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;

	writeSkill("plain-fork", "context: fork\n");
	writeSkill("basic-fork", "context: fork\neffort: basic\n");
	writeSkill("ultra-fork", "context: fork\neffort: ULTRA\n");
	writeSkill("padded-fork", "context: fork\neffort: '  pro  '\n");
	writeSkill("bogus-fork", "context: fork\neffort: enormous\n");
	writeSkill("legacy-fork", "context: fork\neffort: middle\n");
	writeSkill("numeric-fork", "context: fork\neffort: 3\n");
	writeSkill("modelled-fork", "context: fork\nmodel: worker\neffort: ultra\n");
	writeSkill("not-forkable", "effort: ultra\n");
});

afterAll(() => {
	if (savedEnv === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = savedEnv;
	}
	try {
		fs.rmSync(agentDir, { recursive: true, force: true });
	} catch {}
});

describe("ForkableSkillRegistry effort parsing", () => {
	function entry(name: string) {
		return new ForkableSkillRegistry(agentDir).getByName(name);
	}

	it("leaves effort undefined when the key is absent", () => {
		expect(entry("plain-fork")?.effort).toBeUndefined();
	});

	it("accepts each configured level", () => {
		expect(entry("basic-fork")?.effort).toBe("basic");
	});

	it("normalizes case and surrounding whitespace", () => {
		expect(entry("ultra-fork")?.effort).toBe("ultra");
		expect(entry("padded-fork")?.effort).toBe("pro");
	});

	it("drops an unknown level instead of throwing the skill out of the registry", () => {
		expect(entry("bogus-fork"), "an invalid effort must not make the skill disappear").toBeDefined();
		expect(entry("bogus-fork")?.effort).toBeUndefined();
	});

	it("keeps the rejected value so the fork can warn rather than drop it silently", () => {
		expect(entry("bogus-fork")?.invalidEffort).toBe("enormous");
		expect(entry("legacy-fork")?.invalidEffort).toBe("middle");
		expect(entry("numeric-fork")?.invalidEffort).toBe("3");
	});

	it("leaves invalidEffort unset when the value was usable or absent", () => {
		expect(entry("basic-fork")?.invalidEffort).toBeUndefined();
		expect(entry("plain-fork")?.invalidEffort).toBeUndefined();
		expect(entry("padded-fork")?.invalidEffort).toBeUndefined();
	});

	it("drops the retired low/middle/high vocabulary", () => {
		expect(entry("legacy-fork")).toBeDefined();
		expect(entry("legacy-fork")?.effort).toBeUndefined();
	});

	it("drops a non-string value without throwing", () => {
		expect(entry("numeric-fork")).toBeDefined();
		expect(entry("numeric-fork")?.effort).toBeUndefined();
	});

	it("keeps effort alongside a declared model list", () => {
		const forkable = entry("modelled-fork");
		expect(forkable?.model).toEqual(["worker"]);
		expect(forkable?.effort).toBe("ultra");
	});

	it("ignores skills that are not forkable at all", () => {
		expect(entry("not-forkable")).toBeUndefined();
	});
});
