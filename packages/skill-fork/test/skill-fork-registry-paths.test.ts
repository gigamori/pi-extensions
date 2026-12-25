import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForkableSkillRegistry } from "../src/skill-fork-registry.js";

const NBSP = "\u00A0";
const IS_WIN32 = process.platform === "win32";

let root: string;
let agentDir: string;
let skillFile: string;
let otherCwd: string;
let decoyFile: string;
let savedEnv: Record<string, string | undefined>;
let registry: ForkableSkillRegistry;

function comparable(filePath: string): string {
	return filePath.replace(/\\/g, "/").toLowerCase();
}

async function openedByRead(spelling: string, cwd: string): Promise<string | undefined> {
	let opened: string | undefined;
	const tool = createReadToolDefinition(cwd, {
		operations: {
			readFile: async (absolutePath: string) => {
				opened = absolutePath;
				return Buffer.alloc(0);
			},
			access: (absolutePath: string) => fs.promises.access(absolutePath),
		},
	});
	await tool.execute("probe", { path: spelling }, undefined, undefined, undefined).catch(() => {});
	return opened;
}

function shellDriveForms(absolutePath: string): string[] {
	const match = /^([A-Za-z]):[\\/](.*)$/.exec(absolutePath);
	if (!match) return [];
	const drive = match[1].toLowerCase();
	const rest = match[2].replace(/\\/g, "/");
	return [`/${drive}/${rest}`, `/mnt/${drive}/${rest}`, `/cygdrive/${drive}/${rest}`];
}

beforeAll(() => {
	root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi fork reg ")));
	agentDir = path.join(root, "agent dir");
	otherCwd = path.join(root, "elsewhere");
	fs.mkdirSync(otherCwd, { recursive: true });
	const skillDir = path.join(agentDir, "skills", "spaced-fork");
	fs.mkdirSync(skillDir, { recursive: true });
	skillFile = path.join(skillDir, "SKILL.md");
	fs.writeFileSync(skillFile, "---\nname: spaced-fork\ndescription: spaced-fork skill.\ncontext: fork\n---\nBody.\n");

	decoyFile = path.join(root, `agent${NBSP}dir`, "skills", "spaced-fork", "SKILL.md");
	fs.mkdirSync(path.dirname(decoyFile), { recursive: true });
	fs.writeFileSync(decoyFile, "Not a skill.\n");

	savedEnv = {
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
	};
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = agentDir;
	process.env.USERPROFILE = agentDir;
	registry = new ForkableSkillRegistry(agentDir);
});

afterAll(() => {
	for (const [name, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	try {
		fs.rmSync(root, { recursive: true, force: true });
	} catch {}
});

describe("ForkableSkillRegistry.getByPath — spellings that matched before", () => {
	it("registers the skill under test", () => {
		expect(registry.getByName("spaced-fork")?.filePath).toBe(skillFile);
	});

	it.each([
		["the absolute path", () => skillFile],
		["forward slashes", () => skillFile.replace(/\\/g, "/")],
		["a different case", () => skillFile.toUpperCase()],
		["a path with a dot segment", () => path.join(agentDir, "skills", ".", "spaced-fork", "SKILL.md")],
		["a path with a parent segment", () => path.join(agentDir, "skills", "x", "..", "spaced-fork", "SKILL.md")],
	])("still matches %s", (_label, spelling) => {
		expect(registry.getByPath(spelling(), otherCwd)?.name).toBe("spaced-fork");
		expect(registry.getByPath(spelling())?.name).toBe("spaced-fork");
	});

	it.each([
		["relative to cwd", "skills/spaced-fork/SKILL.md"],
		["relative with ./", "./skills/spaced-fork/SKILL.md"],
		["relative with backslashes", "skills\\spaced-fork\\SKILL.md"],
	])("still matches a path %s", (_label, spelling) => {
		expect(registry.getByPath(spelling, agentDir)?.name).toBe("spaced-fork");
	});

	it("still misses other files", () => {
		expect(registry.getByPath(path.join(agentDir, "skills", "spaced-fork", "OTHER.md"), otherCwd)).toBeUndefined();
		expect(registry.getByPath("SKILL.md", otherCwd)).toBeUndefined();
		expect(registry.getByPath("@elsewhere/SKILL.md", root)).toBeUndefined();
	});
});

describe("ForkableSkillRegistry.getByPath — spellings the read tool opens as the same file", () => {
	const absolute = () => skillFile;
	const cases: Array<[string, () => string, () => string]> = [
		["no-break spaces for the spaces in the path", () => absolute().replaceAll(" ", NBSP), () => otherCwd],
		["a file:// URL", () => pathToFileURL(absolute()).href, () => otherCwd],
		["a ~/ path", () => "~/skills/spaced-fork/SKILL.md", () => otherCwd],
	];
	if (IS_WIN32) {
		for (const [index, label] of ["Git Bash /c/", "WSL /mnt/c/", "Cygwin /cygdrive/c/"].entries()) {
			cases.push([`the ${label} form`, () => shellDriveForms(absolute())[index] as string, () => otherCwd]);
		}
	}

	it.each(cases)("%s: the read tool opens the skill file and the registry matches it", async (_label, spelling, cwd) => {
		const opened = await openedByRead(spelling(), cwd());
		expect(opened, "the read tool resolved the spelling").toBeDefined();
		expect(comparable(opened as string)).toBe(comparable(skillFile));
		expect(registry.getByPath(spelling(), cwd())?.name).toBe("spaced-fork");
	});

	it.each(["file://%zz/x", "file:///c/x%2fy"])("does not throw for the malformed file URL %s", (spelling) => {
		expect(() => registry.getByPath(spelling, otherCwd)).not.toThrow();
		expect(registry.getByPath(spelling, otherCwd)).toBeUndefined();
	});
});

describe("ForkableSkillRegistry.getByPath — spellings the read tool does not open as the skill file", () => {
	const cases: Array<[string, () => string, () => string]> = [
		["a leading @ on the absolute path", () => `@${skillFile}`, () => otherCwd],
		["a leading @ on a relative path", () => "@skills/spaced-fork/SKILL.md", () => agentDir],
		["a ~/ path with a leading @", () => "@~/skills/spaced-fork/SKILL.md", () => otherCwd],
	];

	it.each(cases)("%s: the read tool opens no skill file and the registry does not match", async (_label, spelling, cwd) => {
		const opened = await openedByRead(spelling(), cwd());
		expect(opened).toBeUndefined();
		expect(registry.getByPath(spelling(), cwd())).toBeUndefined();
	});

	it("a name that exists as written is opened instead of its ASCII-space form, and the registry does not match it", async () => {
		const opened = await openedByRead(decoyFile, otherCwd);
		expect(opened).toBeDefined();
		expect(comparable(opened as string)).toBe(comparable(decoyFile));
		expect(registry.getByPath(decoyFile, otherCwd)).toBeUndefined();
	});
});
