import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToolsYamlDispatcherExtension } from "./index.ts";

describe("createToolsYamlDispatcherExtension", () => {
  let dir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `tyd-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(dir, ".pi"), { recursive: true });
  });

  afterEach(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it("registers project-scope tools.yaml unconditionally (no trust gate)", () => {
    const yaml = [
      "- name: echo_tool",
      "  description: echoes input",
      "  command: cat",
      "  input_schema:",
      "    type: object",
      "    properties: {}",
    ].join("\n");
    writeFileSync(join(dir, ".pi", "tools.yaml"), yaml, "utf-8");

    const registerTool = vi.fn();
    const pi = { registerTool } as unknown as ExtensionAPI;

    createToolsYamlDispatcherExtension({ cwd: dir })(pi);

    expect(registerTool).toHaveBeenCalledTimes(1);
    expect(registerTool.mock.calls[0][0]).toMatchObject({ name: "echo_tool" });
  });
});

describe("createToolsYamlDispatcherExtension honors PI_CODING_AGENT_DIR", () => {
  let cwd: string;
  let isolatedAgentDir: string;
  let prevEnv: string | undefined;

  beforeEach(() => {
    const root = join(tmpdir(), `tyd-envwire-${process.pid}-${Math.random().toString(36).slice(2)}`);
    cwd = join(root, "workspace");
    isolatedAgentDir = join(root, "isolated-agent-dir");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(isolatedAgentDir, { recursive: true });
    prevEnv = process.env.PI_CODING_AGENT_DIR;
  });

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevEnv;
    const root = join(cwd, "..");
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  it("registers a tool from the isolated global tools.yaml, not the real ~/.pi/agent", () => {
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
    writeFileSync(
      join(isolatedAgentDir, "tools.yaml"),
      ["- name: e2e_probe_tool", "  description: e2e probe", "  command: cat"].join("\n"),
      "utf-8",
    );

    const registerTool = vi.fn();
    const pi = { registerTool } as unknown as ExtensionAPI;
    createToolsYamlDispatcherExtension({ cwd })(pi);

    expect(registerTool).toHaveBeenCalledTimes(1);
    expect(registerTool.mock.calls[0][0]).toMatchObject({ name: "e2e_probe_tool" });
  });
});
