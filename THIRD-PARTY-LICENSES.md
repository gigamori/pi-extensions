# Third-Party & Fork License Ledger

This file is the authoritative audit trail for per-package license authorship in this monorepo. It records, for every package under `packages/`, whether it is an independent work or a fork/derivative of third-party or upstream code, and who the LICENSE copyright holder(s) are. The per-package `LICENSE` file is the legally operative document; this ledger exists to keep that set of files consistent and explainable.

Default license for independently-authored packages: MIT, Takamichi Yanai.

| Package | Classification | Fork origin | LICENSE copyright holder(s) |
|---|---|---|---|
| `packages/btw` | Independent | — | Takamichi Yanai |
| `packages/claude-agent-sdk` | Fork | `claude-agent-sdk-pi` (removed from this repo; itself a dev copy of [prateekmedia/claude-agent-sdk-pi](https://github.com/prateekmedia/claude-agent-sdk-pi)) | Prateek Sunal, Takamichi Yanai |
| `packages/child-session-core` | Independent | — | Takamichi Yanai |
| `packages/decision-models` | Independent (its provider follows the shape of pi's built-in llama.cpp provider, but no code is copied) | — | Takamichi Yanai |
| `packages/llm-wiki` | Independent (in-repo port from a sibling repo under the same authorship, `ai-agent-toolkit/plugins/llm-wiki/`) | — | Takamichi Yanai |
| `packages/model-prompts` | Independent | — | Takamichi Yanai |
| `packages/register-models-dev-providers` | Independent (the conversion of models.dev entries partly ports functions of pi's `packages/ai/catalog`: `normalizeModelsDevModel`, `normalizeCost`, `modelsDevCost`, `getEffortThinkingLevelMap`, `applyGoogleFamilyRules` (from `catalog/families/google.ts`); and of pi's `packages/ai/src/api/google-model-id.ts`: `usesThinkingLevelById`, `isGemini3OrLaterById`, `getGeminiMajorVersion`; pi is MIT, Copyright (c) 2026 Earendil Inc.) | — | Earendil Inc., Takamichi Yanai |
| `packages/remove` | Independent | — | Takamichi Yanai |
| `packages/role-mode` | Independent | — | Takamichi Yanai |
| `packages/shell-timeout` | Independent | — | Takamichi Yanai |
| `packages/skill-fork` | Independent | — | Takamichi Yanai |
| `packages/subagent` | Fork | pi's own `examples/extensions/subagent` (Mario Zechner / earendil-works, MIT) | Mario Zechner, Takamichi Yanai |
| `packages/system-prompt-editor` | Independent | — | Takamichi Yanai |
| `packages/taskflow` | Independent (in-repo copy from a sibling repo under the same authorship, ai-agent-toolkit/plugins/taskflow/) | — | Takamichi Yanai |
| `packages/todolist` | Independent (concept overlaps with pi's `examples/extensions/todo.ts`, but no code/structure in common — data model, error types, and picker flow are unrelated) | — | Takamichi Yanai |
| `packages/tool-loop-guard` | Independent | — | Takamichi Yanai |
| `packages/tools-yaml-dispatcher` | Independent | — | Takamichi Yanai |

## Notes

- `claude-agent-sdk-pi` was a local dev-only copy of prateekmedia's `claude-agent-sdk-pi`, used to develop `claude-agent-sdk`. It was never published, has been deleted from this repo, and its history has been purged from this repo's git history (2026-07-31). `claude-agent-sdk` is now formally treated as its fork descendant for attribution purposes.
- `subagent`'s `agents.ts` retains close structural/algorithmic similarity to pi's upstream example (`loadAgentsFromDir` / `findNearestProjectAgentsDir` / `discoverAgents`); other files (`subagent.ts`, `tools.ts`, `prepare.ts`, `description.ts`, `index.ts`) have been substantially rewritten. The package as a whole is treated as a fork per author decision (2026-07-31), regardless of per-file rewrite extent.
- Packages whose `package.json` previously lacked a `license` field (`claude-agent-sdk`, `system-prompt-editor`, `tools-yaml-dispatcher`) now declare `"license": "MIT"`. `subagent` already declared it.
- `packages/mcp` (`@gigamori/pi-mcp`; independent work, LICENSE copyright holder Takamichi Yanai) was removed from this repo on 2026-10-15, after pi-studio switched to pi's built-in MCP extension. Its history remains in this repo's git history.
- Update this table whenever a package is added, removed, or its fork/authorship status changes.
