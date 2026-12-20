# @gigamori/pi-todolist

Active-driven LLM todo list extension for [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi). Provides a `todo_write` tool with a 4-status linear model (`draft → pending → in_progress → completed`) and a host-driven picker for user confirmation.

`@gigamori/pi-todolist` is **host-neutral**: it imports no editor or OS APIs. Hosts (e.g. [pi-studio](https://github.com/gigamori/pi-studio), CLI pi) supply UI delegates (`inputFn` / `selectFn` / `confirmFn`) and an `onSave` callback at factory creation time.

## Install

This package is a library (its `package.json` has no `pi` field), so it is not installed with `pi install`. Add it to a host or another package as a dependency:

```sh
npm install @gigamori/pi-todolist
```

`peerDependencies`:

- `@earendil-works/pi-coding-agent ^1.5.0`
- `@earendil-works/pi-ai ^1.5.0`
- `@earendil-works/pi-agent-core ^1.5.0`
- `typebox 1.3.27` (exact; also an exact devDependency)

## Concept

When the LLM calls `todo_write`, items are merged into the controller's list by `id`. Each item's status follows the linear lifecycle:

1. **draft** — awaiting user confirmation. Other tool calls are blocked while any item is in draft. Draft items can only be removed through the picker (Refine or Discard) — a `todo_write` payload that omits an existing draft item is rejected with a corrective error message.
2. **pending** — approved, ready to execute.
3. **in_progress** — currently executing.
4. **completed** — done.

The `origin` field on the payload decides the *initial* status of newly-introduced ids:

- `"user_directed"` → new items start in **draft** (force-cast; payload `status` ignored to prevent the LLM from bypassing the gate).
- `"agent_internal"` → new items respect `payload.status` (default: `pending`).

When draft items remain at `agent_end`, the picker fires (via host `selectFn`):

| Choice | Visible when |
|---|---|
| Execute now | always (the only unconditional choice) |
| Refine | `inputFn` is supplied |
| Save to file | `onSave` is supplied |
| Discard | `confirmFn` is supplied |

If `selectFn` itself is missing the picker is skipped (no host surface to present a choice on).

## Factory API

```typescript
import { createTodolistExtension } from "@gigamori/pi-todolist";

const factory = createTodolistExtension({
  ui: {
    inputFn,    // (msg, placeholder?) => Promise<string | null>
    selectFn,   // (pickerId, title, items) => Promise<string | null>
    confirmFn,  // (msg, buttons) => Promise<string | null>
  },
  onSave,       // (ctx: SaveContext) => Promise<{ saved: boolean; path?: string }>
});
```

Public exports (re-exported from the package root):

| Export | Source | Purpose |
|---|---|---|
| `createTodolistExtension` | `index.ts` | Factory entry point |
| `CreateTodolistExtensionOptions` | `index.ts` | Options object type |
| `restoreActiveTodolist` | `index.ts` | Replay latest `todo_write` from a `messages[]` snapshot |
| `getTodolistState` | `state.ts` | Snapshot accessor for host UI |
| `setTodolistStateChangeCallback` | `state.ts` | Wire host UI push on state mutation |
| `buildTodolistProgress` | `status-bar.ts` | Derive `TodolistProgress` for status-bar rendering |
| `TodoItem`, `TodoStatus`, `TodoOrigin`, `TodolistState` | `state.ts` | Core value types |
| `TodolistMode`, `TodolistProgress` | `status-bar.ts` | Status-bar value types |
| `InputFn`, `SelectFn`, `ConfirmFn`, `SaveFn`, `SaveContext` | `picker.ts` | Delegate signature types |

## Host integration

### pi-studio (VS Code)

```typescript
import { createTodolistExtension, type SaveFn } from "@gigamori/pi-todolist";
import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs";

const onSaveTodolist: SaveFn = async (sc) => {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const defaultUri = workspaceRoot
    ? vscode.Uri.file(path.join(workspaceRoot, sc.defaultFilename))
    : vscode.Uri.file(sc.defaultFilename);
  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { Markdown: ["md"] },
    saveLabel: "Save todolist",
  });
  if (!target) return { saved: false };
  await fs.promises.writeFile(target.fsPath, sc.markdown, "utf-8");
  return { saved: true, path: target.fsPath };
};

factories.push(
  createTodolistExtension({
    ui: { inputFn, selectFn, confirmFn },
    onSave: onSaveTodolist,
  }),
);
```

The host also wires snapshot push on todolist state changes:

```typescript
import {
  setTodolistStateChangeCallback,
  buildTodolistProgress,
  getTodolistState,
} from "@gigamori/pi-todolist";

setTodolistStateChangeCallback(sessionId, () => {
  const progress = buildTodolistProgress(getTodolistState(sessionId));
  pushSnapshotToWebview({ todolistProgress: progress });
});
```

The callback is keyed per session — `setTodolistStateChangeCallback(sessionId, cb)`,
`getTodolistState(sessionId)` — so a multi-tab host wires one callback per open session.

After `switchSession` / `fork`, the host should call `restoreActiveTodolist(session.messages, sessionId)` to repopulate the controller from session history. Note this is a **no-op when no controller is registered for that session yet** (i.e. before `session_start` / `session_tree` have run for it), so it re-applies history only when called after those events — it does not itself create a controller.

### CLI pi (host-only sketch)

A minimal CLI host supplies terminal-based delegates and an `onSave` that writes to a chosen path on disk. The package itself depends on no TTY library; the CLI host picks whatever it already uses.

## Restoration semantics

`restoreActiveTodolist(messages)` and the internal `session_start` / `session_tree` restore both call `applyUpdate(payload, origin, { restore: true })`. In restore mode, new items respect `payload.status` even when `origin` is `user_directed`, so a session with all items advanced to `completed` is replayed faithfully on `/resume` (the `user_directed` draft-enforcement applies only to fresh LLM calls during normal operation).

## Build / Test

From the monorepo root:

```bash
pnpm install
pnpm --filter @gigamori/pi-todolist run build     # tsgo -p tsconfig.build.json
pnpm --filter @gigamori/pi-todolist run test      # vitest --run
```

`dist/` is gitignored. `state.test.ts` exercises the controller (`applyUpdate` merge rules, restore mode, derived helpers).

## Origin

This package is the host-neutral extraction of `pi-studio/src/extensions/todolist/` from [`gigamori/pi-studio`](https://github.com/gigamori/pi-studio) (`feat/todolist-active-driven` branch, around commit `3eca3e2`). Per-call commit history is not transplanted; only the latest design (4-status linear model, id-based merge, draft gate, host-driven picker delegate API) is preserved here.

## License

MIT — see [LICENSE](../../LICENSE) at the monorepo root.
