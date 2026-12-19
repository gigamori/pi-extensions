import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveToolsYamlPath } from "./resolve.ts";

describe("resolveToolsYamlPath", () => {
  let dir: string;
  let agentDir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `tyd-resolve-${process.pid}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(dir, ".pi"), { recursive: true });
    agentDir = join(dir, "agent-dir");
    mkdirSync(agentDir, { recursive: true });
  });

  afterEach(() => {
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it("classifies <cwd>/.pi/tools.yaml as project scope (shadows global)", () => {
    const projectFile = join(dir, ".pi", "tools.yaml");
    writeFileSync(projectFile, "[]", "utf-8");
    const { yamlPath, scope } = resolveToolsYamlPath(dir, agentDir, ".pi");
    expect(scope).toBe("project");
    expect(yamlPath).toBe(projectFile);
  });

  it("does not report project scope when <cwd>/.pi/tools.yaml is absent", () => {
    const { scope } = resolveToolsYamlPath(dir, agentDir, ".pi");
    expect(scope).not.toBe("project");
  });

  it("resolves the global file from the injected agentDir when project is absent", () => {
    const globalFile = join(agentDir, "tools.yaml");
    writeFileSync(globalFile, "[]", "utf-8");
    const { yamlPath, scope } = resolveToolsYamlPath(dir, agentDir, ".pi");
    expect(scope).toBe("global");
    expect(yamlPath).toBe(globalFile);
  });

  it("skips the project file and falls through when trustProjectScope is false", () => {
    writeFileSync(join(dir, ".pi", "tools.yaml"), "[]", "utf-8");
    const { scope } = resolveToolsYamlPath(dir, agentDir, ".pi", false);
    expect(scope, "an untrusted workspace must not load <cwd>/.pi/tools.yaml even when it exists").not.toBe("project");
  });

  it("resolves the project file under a rebranded configDirName", () => {
    mkdirSync(join(dir, ".tau"), { recursive: true });
    const projectFile = join(dir, ".tau", "tools.yaml");
    writeFileSync(projectFile, "[]", "utf-8");
    const { yamlPath, scope } = resolveToolsYamlPath(dir, agentDir, ".tau");
    expect(scope).toBe("project");
    expect(yamlPath).toBe(projectFile);
  });

  it("never reads the real home directory (agentDir is fully caller-controlled)", () => {
    const { yamlPath, scope } = resolveToolsYamlPath(dir, agentDir, ".pi");
    expect(scope).toBe("none");
    expect(yamlPath).toBeNull();
  });
});
