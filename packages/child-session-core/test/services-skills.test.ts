import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildChildServicesKey, type CachedServices, getChildServices } from "../src/services.js";

let root: string;
let cwd: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function removeTree(dir: string): Promise<void> {
	for (let attempt = 0; attempt < 10; attempt++) {
		rmSync(dir, { recursive: true, force: true });
		await new Promise((resolve) => setTimeout(resolve, 100));
		if (!existsSync(dir)) return;
	}
}

function writeSkill(base: string, name: string): void {
	const dir = join(base, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: fixture skill ${name}\n---\nBody of ${name}.\n`);
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-services-skills-")));
	cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeSkill(join(agentDir, "skills"), "user-fixture");
	writeSkill(join(cwd, ".pi", "skills"), "project-fixture");
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
});

afterEach(async () => {
	restoreEnv("PI_CODING_AGENT_DIR", savedAgentDir);
	restoreEnv("PI_OFFLINE", savedOffline);
	await removeTree(root);
});

function skillNames(services: CachedServices): string[] {
	return services.resourceLoader
		.getSkills()
		.skills.map((skill) => skill.name)
		.sort();
}

describe("child services: the skills choice is the caller's", () => {
	it("loads the skills a top-level session in the same cwd gets when the caller asks for them", async () => {
		const topLevel = await createAgentSessionServices({ cwd });
		const expected = skillNames(topLevel);
		expect(expected, "the fixture must be visible to a top-level session, or the comparison proves nothing").toEqual(
			expect.arrayContaining(["project-fixture", "user-fixture"]),
		);
		const child = await getChildServices(new Map(), { cwd, systemPrompt: "child", loadSkills: true });
		expect(skillNames(child)).toEqual(expected);
	});

	it("loads no skills for a caller that does not ask, with the same fixture", async () => {
		expect(skillNames(await getChildServices(new Map(), { cwd, systemPrompt: "child" }))).toEqual([]);
		expect(skillNames(await getChildServices(new Map(), { cwd, systemPrompt: "child", loadSkills: false }))).toEqual([]);
	});

	it("keeps the two choices in separate cache entries under one cache", async () => {
		const cache = new Map<string, CachedServices>();
		const withoutSkills = await getChildServices(cache, { cwd, systemPrompt: "child" });
		const withSkills = await getChildServices(cache, { cwd, systemPrompt: "child", loadSkills: true });
		expect(withSkills, "a bundle built without skills must not be handed to a caller that asked for them").not.toBe(withoutSkills);
		expect(skillNames(withoutSkills)).toEqual([]);
		expect(skillNames(withSkills)).toEqual(expect.arrayContaining(["project-fixture", "user-fixture"]));
		expect(await getChildServices(cache, { cwd, systemPrompt: "child" })).toBe(withoutSkills);
		expect(await getChildServices(cache, { cwd, systemPrompt: "child", loadSkills: true })).toBe(withSkills);
	});
});

describe("buildChildServicesKey with the skills choice", () => {
	it("leaves a key built without the choice unchanged and makes the skills-enabled key distinct", () => {
		const plain = buildChildServicesKey("/w", "role", ["a"], true);
		expect(buildChildServicesKey("/w", "role", ["a"], true, false), "the default adds nothing to the key").toBe(plain);
		expect(buildChildServicesKey("/w", "role", ["a"], true, true)).not.toBe(plain);
		expect(buildChildServicesKey("/w", "role", ["a"], false, true)).not.toBe(buildChildServicesKey("/w", "role", ["a"], true, true));
	});
});
