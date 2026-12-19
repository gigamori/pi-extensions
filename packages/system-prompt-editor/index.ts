import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MODEL_SECTION = /^<model>(\r?\n)([^\r\n]*)(\r?\n)<\/model>(?=\r?\n|$)/gm;

function syncModelSection(stored: string, current: string): string {
  const currentMatches = [...current.matchAll(MODEL_SECTION)];
  const storedMatches = [...stored.matchAll(MODEL_SECTION)];
  if (currentMatches.length !== 1 || storedMatches.length !== 1) return stored;
  const body = currentMatches[0][2];
  const match = storedMatches[0];
  const replacement = `<model>${match[1]}${body}${match[3]}</model>`;
  return stored.slice(0, match.index) + replacement + stored.slice(match.index + match[0].length);
}

export default function (pi: ExtensionAPI): void {
  const currentSystemPromptMap = new Map<string, string | null>();

  pi.on("before_agent_start", async (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    if (!sid) return;
    const currentSystemPrompt = currentSystemPromptMap.get(sid) ?? null;
    if (currentSystemPrompt === null) return;
    return { systemPrompt: syncModelSection(currentSystemPrompt, event.systemPrompt) };
  });

  pi.registerCommand("systemprompt", {
    description: "Edit the system prompt for this session",
    handler: async (_args, ctx) => {
      const sid = ctx.sessionManager.getSessionId();
      if (!sid) return;
      const currentSystemPrompt = currentSystemPromptMap.get(sid) ?? null;
      const prefill = currentSystemPrompt ?? ctx.getSystemPrompt();
      const result = await ctx.ui.editor("System Prompt", prefill);
      if (result !== undefined) {
        currentSystemPromptMap.set(sid, result);
      }
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    if (!sid) return;
    currentSystemPromptMap.delete(sid);
  });
}
