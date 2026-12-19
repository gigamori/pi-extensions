// Probe extension of the real-pi legs of verify section I (pi-native-verify.mjs), loaded into pi with -e or as a
// package. It writes one JSON line to $VERIFY_TOOL_CALL_LOG for every `tool_call` event pi emits (the hook that
// permission-gate, workspace-sandbox, protected-paths, shell-guard and auto-checkpoint use), and, at session_start,
// the name and description length of every tool pi knows. It changes nothing: no handler returns a value.
import { appendFileSync } from "node:fs";

export default function (pi) {
  const file = process.env.VERIFY_TOOL_CALL_LOG;
  if (!file) return;
  const write = (entry) => {
    try {
      appendFileSync(file, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
    } catch {
      /* the leg reads the log; a missing line is its finding */
    }
  };
  pi.on("session_start", (_event, ctx) => {
    try {
      write({ event: "tools", session: ctx?.sessionManager?.getSessionId?.(), tools: pi.getAllTools().map((tool) => ({ name: tool.name, descriptionLength: String(tool.description ?? "").length })) });
    } catch (error) {
      write({ event: "tools-error", message: String(error?.message ?? error).slice(0, 200) });
    }
  });
  pi.on("tool_call", (event, ctx) => {
    write({ event: "tool_call", session: ctx?.sessionManager?.getSessionId?.(), toolName: event?.toolName, toolCallId: event?.toolCallId });
  });
}
