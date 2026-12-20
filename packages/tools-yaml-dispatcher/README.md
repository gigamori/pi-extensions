# @gigamori/pi-tools-yaml-dispatcher

A pi coding agent extension that registers each entry of a `tools.yaml`
manifest as an LLM-callable tool. Tool invocations are dispatched to the
entry's `command` via a child process, with JSON-encoded parameters piped to
stdin and stdout returned to the LLM.

## What it does

For every entry in the resolved `tools.yaml`:

1. `pi.registerTool()` is called with the entry's `name`, `description`, and
   `input_schema` (wrapped via `Type.Unsafe` so any JSON Schema is accepted).
2. When the LLM calls the tool, the extension `spawn`s `entry.command` in a
   shell, writes `JSON.stringify(params)` to stdin and closes it.
3. The child's stdout is returned as the tool result text. If it exceeds
   50 KB or 2000 lines, it is tail-truncated and the full output is saved to
   a temp file referenced in the truncation note.
4. A non-zero exit, a `spawn` error, or an `AbortSignal` cancellation throws,
   which pi reports as `isError: true` to the LLM.

## tools.yaml format

A top-level YAML array of entries:

```yaml
- name: extract_frontmatter
  description: Extract frontmatter from a file
  input_schema:
    type: object
    required: [file_or_dir]
    properties:
      file_or_dir:
        type: string
        description: File or directory path
  command: uv run python /path/to/extract_frontmatter.py
```

Required fields per entry: `name`, `command`. Optional: `description`,
`input_schema` (defaults to an empty object schema), and `enabled` (boolean,
defaults to `true`). An entry with `enabled: false` is skipped — it registers
no tool — so you can keep a definition in `tools.yaml` while disabling it.

## Path resolution

The extension looks for `tools.yaml` in this order:

1. `<cwd>/<configDirName>/tools.yaml` — **project** scope (workspace-controlled)
2. `<agentDir>/tools.yaml` — **global** scope (user)

Only the first match is loaded. There is no merging across the two paths.
`agentDir` / `configDirName` resolve via pi's config paths (`agentDir` defaults
to `~/.pi/agent` — follows `PI_CODING_AGENT_DIR` when set; `configDirName`
defaults to `.pi`).

`<cwd>` is `opts.cwd` when a host supplies one, else `process.cwd()`. The bare
default export uses `process.cwd()` (unchanged behaviour for `pi` on the CLI).

## Factory export

Two entry points:

- **Default export** (`import dispatcher from "@gigamori/pi-tools-yaml-dispatcher"`) —
  resolves against `process.cwd()`. Both scopes load. This is the `pi` CLI
  path: the user launched pi from that directory.
- **Named factory** `createToolsYamlDispatcherExtension({ cwd? })`
  — a host (e.g. pi-studio) passes its session cwd. Both **project**- and
  **global**-scope `tools.yaml` load unconditionally; there is no trust gate.
  A host that opens a workspace is treated as trusting that workspace's
  project-scope config (pi-studio's default stance — the opposite of VS Code
  Workspace Trust). **Note**: a project `.pi/tools.yaml` `command` runs shell
  without confirmation and is outside the workspace sandbox, so opening an
  untrusted cloned repo auto-loads its tools.

## Install

From npm:

```bash
pi install npm:@gigamori/pi-tools-yaml-dispatcher
```

From a checkout:

```bash
cd /path/to/pi-extensions/packages/tools-yaml-dispatcher
pnpm install

pi install /absolute/path/to/pi-extensions/packages/tools-yaml-dispatcher
```

The absolute path is appended to `~/.pi/agent/settings.json` `packages:`.
On the next pi start, the extension is auto-loaded and the tools become
callable. Use `/reload` inside pi to re-read `tools.yaml` without restarting.

## Uninstall

```bash
pi remove /absolute/path/to/pi-extensions/packages/tools-yaml-dispatcher
```

## Lifecycle

- Tools are registered once at extension activation. The extension does
  **not** watch `tools.yaml` for changes.
- To pick up changes after a `tools.yaml` regeneration, run `/reload` in pi
  (or restart pi). Pi rebuilds the extension runtime, so old tool entries
  are discarded.

## Error handling

| Condition | Behavior |
|---|---|
| `tools.yaml` missing | Warn, register 0 tools, pi continues |
| YAML parse failure | Warn, register 0 tools, pi continues |
| Entry missing `name`/`command` | Skip that entry, register the rest |
| `spawn` failure | Throw → pi reports `isError: true` |
| Non-zero exit | Throw with stderr and stdout → `isError: true` |
| Abort during execution | SIGTERM, then SIGKILL after 2 s → `isError: true` |

## Constraints

- YAML is the only accepted input format. JSON sidecars or intermediate
  conversions are not supported and not loaded.
- This extension does not modify the source `tools.yaml`.
- Output truncation: 50 KB / 2000 lines tail-truncation. Full output is
  saved to `os.tmpdir()` and a path is included in the result.

## Files

- `index.ts` — Entry point (jiti loads this directly). Default export + the
  `createToolsYamlDispatcherExtension` named factory.
- `resolve.ts` — Pure scope resolution (`resolveToolsYamlPath`); no SDK
  imports so it is unit-testable in isolation. Re-exported from `index.ts`.
- `resolve.test.ts` — vitest for the pure functions (`pnpm test`).
- `package.json` — Manifest with `pi.extensions`, `dependencies.yaml`,
  and peer-dependencies on `@earendil-works/pi-coding-agent` and
  `typebox`.

## Japanese version

A Japanese version of this README is available at [README_ja.md](./README_ja.md).
