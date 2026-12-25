# @gigamori/pi-tool-loop-guard

Pi coding agent extension: aborts a session whose agent calls the same
unregistered tool name three times in a row.

A call to a tool name absent from the session's registry always fails with
the identical `Tool <name> not found` result — no retry of that same call can
ever succeed. While codemode is enabled, a direct call to a tool that only
codemode scripts can reach fails the same way with the result
`Tool <name> is not available as a direct tool call: ...`, which is counted
too. This guard watches `tool_execution_end` events, counts consecutive
failures of these two shapes for the same tool name, and calls `ctx.abort()`
on the session once the count reaches 3. A live tool's own runtime error
(e.g. a failing bash command) is a different failure shape and is never
counted.

## Usage

```ts
import { createToolLoopGuardExtension } from "@gigamori/pi-tool-loop-guard";

registerExtension(createToolLoopGuardExtension());
```

No configuration options. On a stop the extension writes the reason with
`console.warn`, appends a `tool-loop-guard-abort` custom message
(`display: true`) to the session with `pi.sendMessage`, and calls `ctx.abort()`.
