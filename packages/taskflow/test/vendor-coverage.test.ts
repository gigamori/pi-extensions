import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENTS } from "../src/events.js";
import { resolvePaths } from "../src/paths.js";
import { generateSkills } from "../src/skills-gen.js";
import { mapToolInput } from "../src/tool-input.js";

const VENDOR_ROOT = resolvePaths().vendorRoot;
const EXCLUDED_SCRIPTS = ["hooks/session_sync.py"];
const ADAPTER_ONLY_ROWS = ["UserPromptSubmit hooks/child_context.py"];
const TOOL_EVENTS = ["PreToolUse", "PostToolUse"];
const UNFILTERED_EVENTS = ["UserPromptSubmit", "PreCompact", "Stop"];
const SESSION_START_SOURCE = "compact";
const CC_ONLY_TOOLS = ["NotebookEdit"];
const PI_TOOLS = ["read", "write", "edit", "bash", "grep"];
const COMMAND_SCRIPT = /\$\{CLAUDE_PLUGIN_ROOT\}\/(hooks\/[\w.-]+\.py)$/;

interface HookCommand {
	type: string;
	command: string;
}

interface HookGroup {
	matcher?: string;
	hooks: HookCommand[];
}

interface Registration {
	event: string;
	matcher: string | undefined;
	script: string;
}

function registrations(): Registration[] {
	const file = JSON.parse(readFileSync(join(VENDOR_ROOT, "hooks", "hooks.json"), "utf-8")) as {
		hooks: Record<string, HookGroup[]>;
	};
	return Object.entries(file.hooks).flatMap(([event, groups]) =>
		groups.flatMap((group) =>
			group.hooks.map((hook) => ({
				event,
				matcher: group.matcher,
				script: COMMAND_SCRIPT.exec(hook.command)?.[1] ?? hook.command,
			})),
		),
	);
}

function ccToolOf(piTool: string): string | undefined {
	return mapToolInput(piTool, {}, tmpdir())?.toolName;
}

function toolRegistrations(): Registration[] {
	return registrations().filter((registration) => TOOL_EVENTS.includes(registration.event));
}

describe("the adapter's hook table against the vendored hooks.json", () => {
	it("runs every vendored hook script under its registered event, except the plan and memory sync hook, and only the listed rows besides", () => {
		const vendored = registrations()
			.filter((registration) => !EXCLUDED_SCRIPTS.includes(registration.script))
			.map((registration) => `${registration.event} ${registration.script}`)
			.sort();
		const adapter = EVENTS.flatMap((entry) => entry.scripts.map((script) => `${entry.ccEvent} ${script}`)).sort();

		expect(adapter).toEqual([...vendored, ...ADAPTER_ONLY_ROWS].sort());
	});

	it("still finds the plan and memory sync hook registered, so leaving it out stays a decision", () => {
		expect(registrations().map((registration) => registration.script)).toEqual(
			expect.arrayContaining(EXCLUDED_SCRIPTS),
		);
	});

	it("finds each adapter-only row's script vendored and not registered in hooks.json, so running it stays a decision", () => {
		const scripts = ADAPTER_ONLY_ROWS.map((row) => row.slice(row.indexOf(" ") + 1));
		const registered = registrations().map((registration) => registration.script);

		expect({
			vendored: scripts.filter((script) => existsSync(join(VENDOR_ROOT, script))),
			registered: scripts.filter((script) => registered.includes(script)),
		}).toEqual({ vendored: scripts, registered: [] });
	});

	it("fires each tool hook for exactly the Pi tools its matcher names", () => {
		const actual = toolRegistrations().map((registration) => {
			const entry = EVENTS.find((candidate) => candidate.scripts.includes(registration.script));
			return [registration.script, PI_TOOLS.filter((tool) => entry?.match(tool) ?? false)];
		});
		const expected = toolRegistrations().map((registration) => {
			const named = (registration.matcher ?? "").split("|");
			return [registration.script, PI_TOOLS.filter((tool) => named.includes(ccToolOf(tool) ?? ""))];
		});

		expect(actual).toEqual(expected);
	});

	it("names no tool in a matcher that has no Pi counterpart, beyond the known Claude Code-only ones", () => {
		const mapped = PI_TOOLS.map(ccToolOf);
		const unmapped = toolRegistrations()
			.flatMap((registration) => (registration.matcher ?? "").split("|"))
			.filter((tool) => !mapped.includes(tool));

		expect([...new Set(unmapped)].sort()).toEqual(CC_ONLY_TOOLS);
	});

	it("registers SessionStart hooks only for the compact source", () => {
		const matchers = registrations()
			.filter((registration) => registration.event === "SessionStart")
			.map((registration) => registration.matcher);

		expect([...new Set(matchers)]).toEqual([SESSION_START_SOURCE]);
	});

	it("leaves the UserPromptSubmit, PreCompact and Stop hooks unfiltered", () => {
		const filtered = registrations().filter(
			(registration) => UNFILTERED_EVENTS.includes(registration.event) && registration.matcher !== undefined,
		);

		expect(filtered).toEqual([]);
	});
});

describe("the generated skills against the vendored skills", () => {
	let target: string;

	beforeEach(() => {
		target = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-taskflow-vendor-coverage-")));
	});

	afterEach(() => {
		rmSync(target, { recursive: true, force: true });
	});

	it("generates one skill for each vendored skill directory", () => {
		const log = vi.fn();
		const generated = generateSkills(VENDOR_ROOT, target, log);

		expect({
			dir: generated?.dir,
			skills: readdirSync(target).sort(),
			logged: log.mock.calls,
		}).toEqual({
			dir: target,
			skills: readdirSync(join(VENDOR_ROOT, "skills")).sort(),
			logged: [],
		});
	});
});
