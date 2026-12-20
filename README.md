# pi-extensions

Monorepo of pi coding agent extensions for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi). Packages are **host-neutral** — they import no host API; the host (CLI pi, [pi-studio](https://github.com/gigamori/pi-studio), or any other pi SDK consumer) supplies UI delegates and OS-bound callbacks, through a factory where one is exported or otherwise via the `ctx` passed to the extension.

## Packages

| Package | Description |
|---|---|
| [`packages/btw`](packages/btw/) | `/btw` ephemeral single side question — inherits the current conversation context, uses no tools, is not recorded in the session, and dismisses as an overlay. |
| [`packages/claude-agent-sdk`](packages/claude-agent-sdk/) | Registers a pi provider that routes LLM calls through the Claude Agent SDK (the `claude` binary), driving Claude as a plain pi model — pi's own prompt and tools, Claude Code behavior off. Also provides optional `claude_web_search` / `claude_web_fetch` tools, offered only while a model of this provider is selected, that run Claude Code's built-in WebSearch / WebFetch. Fork of `claude-agent-sdk-pi` (in turn forked from prateekmedia/claude-agent-sdk-pi); see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md). |
| [`packages/decision-models`](packages/decision-models/) | Registers local decision servers (llama.cpp `/v1/systemone`) in pi's model registry as classifier providers, binds each use of a decision model to one model, and offers `classifyWithRole`, the `decision_model` codemode tool and `/decision-models`. |
| [`packages/llm-wiki`](packages/llm-wiki/) | llm-wiki knowledge base integration via a subprocess boundary to a Python common layer (`llmwiki/`, an upstream copy). Bundled into pi-studio (commit `fd4c462`). |
| [`packages/register-models-dev-providers`](packages/register-models-dev-providers/) | Registers the chat models of an allowlist of [models.dev](https://models.dev) providers as native providers `models-dev/<id>`, with the destinations and key variable pinned on first use and shown at `/login`. |
| [`packages/role-mode`](packages/role-mode/) | Per-turn cognitive mode / role injection via `mode:<name>` and `role:<value>` slugs. Single-file YAML config with 3-tier merge (bundled default → global → project-local). |
| [`packages/skill-fork`](packages/skill-fork/) | `context:fork` skill support — runs skills in isolated child sessions with read-path cancellation, stop confirmation and outcome reporting. |
| [`packages/subagent`](packages/subagent/) | SDK-based subagent tool with context modes, host-configured effort profiles and explicit models, read-only delegation contract observation/resolution and pinned launch evidence, a call-level deadline and stop outcome, Claude Code compatibility, and nested agent support. Fork of pi's own `examples/extensions/subagent`; see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md). |
| [`packages/system-prompt-editor`](packages/system-prompt-editor/) | Lets users edit and override the session system prompt via the `/systemprompt` command. |
| [`packages/taskflow`](packages/taskflow/) | Project-based task / progress management with progress capture, routing, drift detection, and project-notes retrieval (per-turn location + vector push, on-demand body reads). |
| [`packages/todolist`](packages/todolist/) | Active-driven LLM todo list with a 4-status linear model (`draft → pending → in_progress → completed`), draft gate, and host-driven picker for user confirmation. |
| [`packages/tools-yaml-dispatcher`](packages/tools-yaml-dispatcher/) | Registers each `tools.yaml` entry as an LLM tool, dispatching invocations to its command via stdin/stdout JSON. |

## Layout

```
pi-extensions/
├── package.json              # pnpm workspaces root
├── pnpm-workspace.yaml       # workspace packages, overrides
├── pnpm-lock.yaml
├── tsconfig.base.json        # shared TS compiler options (ES2022 / Node16)
├── biome.json                # lint/format config
├── .gitignore
├── LICENSE                   # MIT
├── README.md                 # this file
└── packages/                 # one workspace per extension (see Packages)
    ├── btw/
    ├── claude-agent-sdk/
    ├── decision-models/
    ├── llm-wiki/               # bundled into pi-studio; llmwiki/ is an upstream copy
    ├── register-models-dev-providers/
    ├── role-mode/
    ├── skill-fork/
    ├── subagent/
    ├── system-prompt-editor/
    ├── taskflow/
    ├── todolist/             # e.g. package.json, tsconfig.build.json, README.md, src/*.ts
    └── tools-yaml-dispatcher/
```

## Build / Test / Check

```bash
pnpm install
pnpm run build      # tsgo build per workspace
pnpm run test       # vitest --run per workspace
pnpm run check      # biome check --write --error-on-warnings + tsgo --noEmit
```

Local development uses the sibling layout `pi/`, `pi-web-ui/`, `pi-extensions/`,
`pi-studio/`. The `@earendil-works/pi-*` packages are declared as registry ranges in each
`package.json`; `overrides` in `pnpm-workspace.yaml` resolve them to the sibling pi
checkout (`file:../pi/packages/*`) for development. Do not substitute another checkout. Build `@gigamori/pi-shell-timeout`
before `@gigamori/pi-child-session-core`, `@gigamori/pi-child-session-core` before its
consumers, and `@gigamori/pi-role-mode` before `@gigamori/pi-btw`.

| Dependency scope | Declaration |
| --- | --- |
| Existing pi peers in btw, child-session-core, decision-models, llm-wiki, remove, role-mode, skill-fork, subagent, taskflow, todolist, tool-loop-guard | `^1.5.0` |
| Claude provider pi-ai / pi-coding-agent peers | `^1.5.0` |
| pi-ai / pi-coding-agent peers in register-models-dev-providers | `^1.8.0` |
| Root direct Anthropic SDK development anchor | exact `0.129.0` |
| Root pi-agent-core development anchor | `^1.10.0` (resolved to `file:../pi/packages/agent` by the `overrides`) |
| Standalone TypeBox development / peer in claude-agent-sdk, decision-models, llm-wiki, subagent, taskflow, todolist | exact `1.3.27` / exact `1.3.27` |
| Claude Agent SDK | exact `0.3.352` |

Peer ranges are declarations, not proof of a shared installed graph or compatibility
with every future 1.x version. Verify resolved versions/realpaths and run the relevant
package builds/tests. Node engine declaration debt is unchanged by this migration.

Build tool: [`@typescript/native-preview`](https://www.npmjs.com/package/@typescript/native-preview) (`tsgo`). Lint / format: [Biome](https://biomejs.dev/) `2.5.3`.

> Note (git install): each package's `dist/` is not committed. Installing a package straight from a git checkout (e.g. `pi install git:…`) requires a build step afterward; the published npm tarballs ship `dist/` via each package's `files`, while a raw git clone does not.

## Engines

`node >= 20.6.0` (matches the `pi-coding-agent` peerDep constraint).

## License

MIT — see [LICENSE](LICENSE). Some packages are forks of, or derived from, third-party or upstream code and carry additional copyright holders in their own `LICENSE` file; see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for the full per-package ledger.
