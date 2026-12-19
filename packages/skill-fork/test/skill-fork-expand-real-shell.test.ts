import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandShellInjections } from "../src/skill-fork-expand.js";

let hasShell = true;
try {
	getShellConfig();
} catch {
	hasShell = false;
}

describe.skipIf(!hasShell)("expandShellInjections — real shell from getShellConfig()", () => {
	let cwd: string;

	beforeEach(() => {
		cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skillfork-real-"));
	});

	afterEach(() => {
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it("expands an inline injection", () => {
		expect(expandShellInjections("!`echo skill-fork-ok`", cwd, "bash")).toBe("skill-fork-ok");
	});

	it("expands a fenced injection with a POSIX construct", () => {
		const body = "```!\nx=skill; echo $x-fork\n```";
		expect(expandShellInjections(body, cwd, "bash")).toBe("skill-fork");
	});
});
