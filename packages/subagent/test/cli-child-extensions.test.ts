import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCliChildExtensionsProvider } from "../src/index.js";

let root: string;
let agentDir: string;
let cwd: string;

function writePackage(name: string): string {
	const dir = join(root, "pkgs", name.replace("/", "__"));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", pi: { extensions: ["./index.js"] } }));
	writeFileSync(join(dir, "index.js"), "export default function () {}\n");
	return dir;
}

function writeSettings(dir: string, settings: unknown): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pi-sub-cli-ext-")));
	agentDir = join(root, "agent");
	cwd = join(root, "work");
	mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("CLI child extensions provider", () => {
	it("hands children the parent's packages by default (no declaration needed)", async () => {
		writeSettings(agentDir, { packages: [writePackage("@t/router")] });
		const config = await createCliChildExtensionsProvider(agentDir)(cwd, { projectTrusted: true });
		expect(config.defaultAll).toBe(true);
		expect(config.entries.map((entry) => entry.id)).toContain("@t/router");
	});

	it("resolves the trusted and untrusted sets separately", async () => {
		writeSettings(join(cwd, ".pi"), { packages: [writePackage("@t/project-router")] });
		const provider = createCliChildExtensionsProvider(agentDir);
		const untrusted = await provider(cwd, { projectTrusted: false });
		const trusted = await provider(cwd, { projectTrusted: true });
		expect(untrusted.entries.map((entry) => entry.id)).not.toContain("@t/project-router");
		expect(trusted.entries.map((entry) => entry.id)).toContain("@t/project-router");
	});
});
