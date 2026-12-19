# @gigamori/pi-remove

A pi coding agent extension that adds `/remove`: it **permanently deletes the current session** together with the **child and grandchild sessions** that `subagent`, `skill-fork` and the taskflow `Agent` tool created below it.

Japanese version: [README_ja.md](README_ja.md)

## Usage

Open a session (for example with `/resume`), check what is in it, then run:

```
/remove
```

A confirmation dialog opens with the outcome and the warnings: how many session files will be deleted (this session plus its child and grandchild sessions), that it cannot be undone, and that another pi process or window that has the session open is not detected. Below that it lists the session's name (or the start of its first user message), the child and grandchild sessions that will be deleted (kind and goal, up to 20, then `+N more`), anything the lineage check could not match, and, last, the session file path. After you confirm, pi leaves the session and the old files are deleted once it has shut down. By default pi leaves by switching to a new empty session; a host can leave another way (see [Hosts](#hosts)).

There is no trash and no undo.

## What is deleted

- The current session file.
- Every child and grandchild session found through lineage: a `.jsonl` file in `<session dir>/subagents/` (and `subagents/subagents/` for a grandchild, and so on) whose own `session-lineage` entry names its parent. `kind` is not used as a filter, so a kind that a later package puts under `subagents/` is found too.

## What is not deleted

- Sessions created by `/fork` or a branch. Their header names a parent, but the lineage entry is what counts here.
- `/handoff` target sessions. They carry a `session-lineage` entry too, but live in the ordinary session directory, which is not searched.
- taskflow's per-session state file `_projects/_state/<session id>.json`. This package does not import taskflow and does not read or write that file.
- Directories, including `subagents/`, which is shared with other parents.
- pi-studio checkpoint refs (`refs/pi-checkpoints/<id>`). This package has no code that touches them.
- Anything already sent to the model provider or to Claude Code.
- Files that the session refers to (a `childSessionPath` value in its entries) but that the scan did not return as children. The dialog lists them as mismatches; they are never added to the deletion set.

## When it refuses

Nothing is deleted, and the reason is shown (the notice starts with `remove: Nothing was deleted.`), when:

- the host has no UI (print and JSON modes): the confirmation cannot be asked, and there is no flag to skip it;
- the agent is not idle or messages are queued;
- the session has no file (`--no-session`, in-memory) or the file has not been written yet;
- you decline the confirmation, or a `session_before_switch` handler cancels the switch (default path only: a host that supplies `leaveSession` does not go through `ctx.newSession`, so `session_before_switch` is not consulted unless the host does it itself);
- the host switches sessions without running the `withSession` callback. The original session is then left in place;
- a host that supplies `leaveSession` does not close the session (`cancelled: true`), returns without running the deletion step, or fails to close the session. The original session is then left in place, and the notice names the host instead of the session switch.

## How it works

1. **Plan.** From the session file, each parent's `subagents/` directory is read one level at a time. Only the first 8 lines (at most 64 KB) of each file are read; a file is a child when its header is a session header and its first `session-lineage` entry names that parent on a normalized path (`path.resolve`; on Windows also `\` separators and lower case). No model is involved and no index is built, so each parent re-reads the head of every file in its directory.
2. **Confirm.** `ctx.ui.confirm` shows the plan.
3. **Leave, then delete.** By default the old session is left by switching: `ctx.newSession({ withSession })` is called. pi runs `withSession` only after the old session has emitted `session_shutdown` and been disposed, so shutdown handlers cannot write to a file that is already gone. The deletion runs inside `withSession`, and the result is reported through the new session's `notify`. A host can replace this step with `RemoveOptions.leaveSession` (see [Hosts](#hosts)); the deletion then runs in the `afterLeave` callback the host calls once it has closed the session, and the result is reported through the `notify` the host passes to `afterLeave`.
4. **Execute.** Nodes are deleted descendants first, the session last. Immediately before each `unlink`:
   - a child must lie below `<session dir>/subagents/`;
   - the file must be a regular file (not a link or directory) with the `.jsonl` extension;
   - its first line must still be a session header.

   A file that is already gone counts as deleted. After the run, every file reported as deleted is checked again with `existsSync`, and any that remain are reported.
5. **Partial failure.** If any descendant cannot be deleted (a guard refused it, or `unlink` failed), that node and all of its ancestors, the session included, are kept and listed as `Kept`. Discovery starts from the session and follows lineage downward, so removing an ancestor would leave the remaining descendants unreachable. Open the kept session with `/resume` and run `/remove` again. The first line of the notification gives the counts (deleted, failed, kept) and no path; the paths and reasons follow.

The command never throws out of `withSession` or `afterLeave`: failures, including unexpected exceptions, end up in the report.

## Hosts

- **pi CLI (interactive) and RPC mode:** supported. Both provide the UI context needed for the dialog, and pi's `newSession` runs `withSession` after the old session is closed.
- **Print mode:** refused (no UI).
- **Other hosts:** unless the host supplies `leaveSession`, the extension relies on `withSession` being run after the old session is closed. A host that ignores `withSession` leaves the original session untouched, and the command says so.
- **A host that supplies `leaveSession`:** pass it to the factory.

  ```ts
  import { createRemoveExtension, type LeaveSession } from "@gigamori/pi-remove";

  const leaveSession: LeaveSession = async (ctx, afterLeave) => {
    // close the session ctx belongs to, and wait until it has shut down
    await afterLeave((message, type) => showNotification(message, type));
    return { cancelled: false };
  };
  const factory = createRemoveExtension({ leaveSession });
  ```

  The contract:
  - Call `afterLeave(notify)` only after the old session has shut down (`session_shutdown` handled, session disposed). Calling it earlier lets the old session's shutdown handlers recreate the deleted file.
  - `afterLeave` runs the deletion and reports through the `notify` it is given, which is the only place the report goes. It never rejects.
  - If the session was not left, resolve `{ cancelled: true }` without calling `afterLeave`. Nothing is deleted.
  - Reject only when the session was not left. A rejection after `afterLeave` ran is reported as an error after the deletion step, through the `notify` handed to `afterLeave` (so that `notify` can be called a second time) and `console.error`; the old `ctx` is not used for it.
  - The old `ctx` is invalid once the session has been closed; do not use it after that.

  Without `leaveSession`, behaviour is unchanged: `createRemoveExtension()` and the default export use `ctx.newSession({ withSession })`, which is what the pi CLI loads.
- **pi-studio (VS Code extension):** passes a `leaveSession` that closes the session's tab the way the tab's close button does, waits for the close to finish, and then runs the deletion. Instead of switching to a new session, if the removed session's tab was the active one, the active tab moves to the tab on the right of it, else the one on the left, and a new session is opened only when the removed session was the only one. If the removed session's tab was not the active one, the active tab does not change. Editor tabs and browser pages that showed the session are closed. The result is shown as a VS Code notification. pi-studio-web-host does not pass `leaveSession` and keeps the default path.

## Limitations

- A pi process or window that has the same session file open elsewhere is not detected. If it appends afterwards, a file without a header may be recreated at the old path.
- Child discovery depends on the `session-lineage` entry that `@gigamori/pi-child-session-core` writes. A child file that has no such entry is not found, and is therefore not deleted.
- The scan time on a directory with a thousand sessions has not been measured.

### UNVERIFIED

- **claude-agent-sdk provider.** Its per-session state is keyed by `session:<sessionId>` and is released in its own `session_shutdown` handler (`packages/claude-agent-sdk/index.ts`), which runs before this package deletes anything. The provider also passes `persistSession: false` to Claude Code, so no Claude Code transcript should exist. Whether Claude Code leaves any data of its own for these sessions has not been checked at runtime. This package does not touch it.
- **`/fork` and branch sessions** whose header `parentSession` names a file that is now gone: how pi displays them has not been checked.

## Peer dependencies

`@earendil-works/pi-coding-agent` is a **peerDependency**, provided by the host; the package uses its types only. `@gigamori/pi-child-session-core` is a regular dependency and provides the lineage scan. The published package ships `dist/`, `README.md` and `README_ja.md`.

## Build / test

```
pnpm run build
pnpm run test
```

The tests import `@gigamori/pi-child-session-core` through its built `dist/`, so build that package first.
