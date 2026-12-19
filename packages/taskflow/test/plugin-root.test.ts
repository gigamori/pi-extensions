import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePaths } from "../src/paths.js";
import { expandPluginRoot, PLUGIN_ROOT_PLACEHOLDER } from "../src/plugin-root.js";

const VENDOR_ROOT = resolvePaths().vendorRoot;
const AGENTS_DIR = join(VENDOR_ROOT, "agents");
const LEFTOVER_CLAUDE_VARIABLE = /\$\{?CLAUDE_[A-Z0-9_]*\}?/g;

function leftoverClaudeVariables(text: string): string[] {
	return text.match(LEFTOVER_CLAUDE_VARIABLE) ?? [];
}

describe("expandPluginRoot", () => {
	it("replaces every placeholder with the vendor root", () => {
		const source = `run "${PLUGIN_ROOT_PLACEHOLDER}/scripts/a.py" then ${PLUGIN_ROOT_PLACEHOLDER}/scripts/b.py`;
		expect(expandPluginRoot("/path/to/vendor", source)).toBe('run "/path/to/vendor/scripts/a.py" then /path/to/vendor/scripts/b.py');
	});

	it("writes a backslash vendor root with forward slashes", () => {
		expect(expandPluginRoot("C:\\Users\\<user>\\vendor", `${PLUGIN_ROOT_PLACEHOLDER}/scripts/view_progress.py`)).toBe(
			"C:/Users/<user>/vendor/scripts/view_progress.py",
		);
	});

	it("leaves text without the placeholder unchanged", () => {
		expect(expandPluginRoot("/path/to/vendor", "no placeholder here")).toBe("no placeholder here");
	});
});

describe("vendored agent bodies after expansion", () => {
	const agentFiles = readdirSync(AGENTS_DIR).filter((name) => name.endsWith(".md"));

	it("finds the vendored agent files", () => {
		expect(agentFiles.length).toBeGreaterThan(0);
	});

	it.each(agentFiles)("leaves no Claude Code variable in %s", (name) => {
		const expanded = expandPluginRoot(VENDOR_ROOT, readFileSync(join(AGENTS_DIR, name), "utf-8"));
		expect(leftoverClaudeVariables(expanded)).toEqual([]);
	});

	it("reports a Claude Code variable the expansion does not cover", () => {
		const expanded = expandPluginRoot(
			"/path/to/vendor",
			`a "${PLUGIN_ROOT_PLACEHOLDER}/x" b "\${CLAUDE_PLUGIN_DATA}/y" c $CLAUDE_PROJECT_DIR`,
		);
		expect(leftoverClaudeVariables(expanded)).toEqual(["${CLAUDE_PLUGIN_DATA}", "$CLAUDE_PROJECT_DIR"]);
	});
});
