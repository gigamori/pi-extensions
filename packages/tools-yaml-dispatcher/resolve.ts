// Pure tools.yaml scope-resolution. Split out of index.ts so it
// is unit-testable WITHOUT pulling in the pi-coding-agent SDK (index.ts imports
// truncateTail/ExtensionAPI etc.). index.ts re-exports everything here.
// `agentDir` / `configDirName` are resolved by index.ts (via `getAgentDir()` /
// `CONFIG_DIR_NAME`) and passed in — this module never imports the SDK, so it
// stays cheap to import from tests and does not register the SDK's
// module-load side effects.

import * as fs from "node:fs";
import * as path from "node:path";

export type ToolsYamlScope = "project" | "global" | "none";

export interface ToolsYamlDispatcherOptions {
  /** Directory to resolve `<cwd>/<configDirName>/tools.yaml` against. Defaults to process.cwd(). */
  cwd?: string;
  /**
   * When false, the PROJECT-scope file (`<cwd>/<configDirName>/tools.yaml`) is
   * skipped and resolution falls through to GLOBAL (`<agentDir>/tools.yaml`).
   * Used by the host's unified project-trust gate to withhold
   * workspace-controlled tools in an untrusted workspace while keeping the
   * user's global tools. Defaults to true (project scope loaded — CLI-compatible
   * behavior).
   */
  trustProjectScope?: boolean;
}

/**
 * Resolve the active tools.yaml and classify its scope. PROJECT = workspace
 * `<cwd>/<configDirName>/tools.yaml`, GLOBAL = `<agentDir>/tools.yaml`.
 * Project-local shadows global (first hit wins), matching the historical order.
 * When `trustProjectScope` is false the PROJECT file is skipped entirely so
 * resolution falls through to GLOBAL (an untrusted workspace keeps user tools).
 */
export function resolveToolsYamlPath(
  cwd: string,
  agentDir: string,
  configDirName: string,
  trustProjectScope = true,
): {
  yamlPath: string | null;
  scope: ToolsYamlScope;
} {
  if (trustProjectScope) {
    const projectLocal = path.join(cwd, configDirName, "tools.yaml");
    if (fs.existsSync(projectLocal)) return { yamlPath: projectLocal, scope: "project" };
  }
  const global = path.join(agentDir, "tools.yaml");
  if (fs.existsSync(global)) return { yamlPath: global, scope: "global" };
  return { yamlPath: null, scope: "none" };
}
