import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "./index.js";

function createMockPi() {
  const handlers: Record<string, Function> = {};
  const commands: Record<string, { description?: string; handler: Function }> = {};

  const pi = {
    on: (event: string, handler: Function) => {
      handlers[event] = handler;
    },
    registerCommand: (name: string, opts: { description?: string; handler: Function }) => {
      commands[name] = opts;
    },
  } as unknown as ExtensionAPI;

  return { pi, handlers, commands };
}

describe("system-prompt-editor extension", () => {
  it("registers before_agent_start handler and systemprompt command", () => {
    const { pi, handlers, commands } = createMockPi();
    extension(pi);
    expect(handlers.before_agent_start).toBeDefined();
    expect(commands.systemprompt).toBeDefined();
    expect(commands.systemprompt.description).toBe("Edit the system prompt for this session");
  });

  it("before_agent_start returns undefined when no edit has been made", async () => {
    const { pi, handlers } = createMockPi();
    extension(pi);
    const ctx = { sessionManager: { getSessionId: () => "s1" } };
    const result = await handlers.before_agent_start({ systemPrompt: "default prompt" }, ctx);
    expect(result).toBeUndefined();
  });

  it("after editing, before_agent_start returns the edited prompt", async () => {
    const { pi, handlers, commands } = createMockPi();
    extension(pi);

    const ctx = {
      sessionManager: { getSessionId: () => "s1" },
      getSystemPrompt: () => "default prompt",
      ui: { editor: vi.fn().mockResolvedValue("custom prompt") },
    };

    await commands.systemprompt.handler("", ctx);
    const result = await handlers.before_agent_start({ systemPrompt: "default prompt" }, ctx);
    expect(result).toEqual({ systemPrompt: "custom prompt" });
  });

  it("editor is prefilled with default system prompt on first invocation", async () => {
    const { pi, commands } = createMockPi();
    extension(pi);

    const editorMock = vi.fn().mockResolvedValue(undefined);
    const ctx = {
      sessionManager: { getSessionId: () => "s1" },
      getSystemPrompt: () => "default prompt",
      ui: { editor: editorMock },
    };

    await commands.systemprompt.handler("", ctx);
    expect(editorMock).toHaveBeenCalledWith("System Prompt", "default prompt");
  });

  it("editor is prefilled with previous edit on subsequent invocations", async () => {
    const { pi, commands } = createMockPi();
    extension(pi);

    const editorMock = vi.fn().mockResolvedValue("first edit");
    const ctx = {
      sessionManager: { getSessionId: () => "s1" },
      getSystemPrompt: () => "default prompt",
      ui: { editor: editorMock },
    };

    await commands.systemprompt.handler("", ctx);
    editorMock.mockResolvedValue(undefined);
    await commands.systemprompt.handler("", ctx);
    expect(editorMock).toHaveBeenLastCalledWith("System Prompt", "first edit");
  });

  it("cancelling editor does not change the state", async () => {
    const { pi, handlers, commands } = createMockPi();
    extension(pi);

    const ctx = {
      sessionManager: { getSessionId: () => "s1" },
      getSystemPrompt: () => "default prompt",
      ui: { editor: vi.fn().mockResolvedValue(undefined) },
    };

    await commands.systemprompt.handler("", ctx);
    const result = await handlers.before_agent_start({ systemPrompt: "default prompt" }, ctx);
    expect(result).toBeUndefined();
  });

  it("editing after a previous edit updates the override", async () => {
    const { pi, handlers, commands } = createMockPi();
    extension(pi);

    const editorMock = vi.fn().mockResolvedValue("first");
    const ctx = {
      sessionManager: { getSessionId: () => "s1" },
      getSystemPrompt: () => "default prompt",
      ui: { editor: editorMock },
    };

    await commands.systemprompt.handler("", ctx);
    editorMock.mockResolvedValue("second");
    await commands.systemprompt.handler("", ctx);

    const result = await handlers.before_agent_start({ systemPrompt: "default prompt" }, ctx);
    expect(result).toEqual({ systemPrompt: "second" });
  });

  describe("model section sync", () => {
    async function run(stored: string, current: string) {
      const { pi, handlers, commands } = createMockPi();
      extension(pi);
      const ctx = {
        sessionManager: { getSessionId: () => "s1" },
        getSystemPrompt: () => current,
        ui: { editor: vi.fn().mockResolvedValue(stored) },
      };
      await commands.systemprompt.handler("", ctx);
      return handlers.before_agent_start({ systemPrompt: current }, ctx);
    }

    it("replaces the stored model section with the current one", async () => {
      const stored = "intro\n<model>\nmodel A\n</model>\noutro";
      const current = "base\n<model>\nmodel B\n</model>\nend";
      expect(await run(stored, current)).toEqual({
        systemPrompt: "intro\n<model>\nmodel B\n</model>\noutro",
      });
    });

    it("keeps the stored prompt when it has no model section", async () => {
      const stored = "custom prompt";
      const current = "base\n<model>\nmodel B\n</model>";
      expect(await run(stored, current)).toEqual({ systemPrompt: stored });
    });

    it("keeps the stored prompt when the current prompt has no model section", async () => {
      const stored = "<model>\nmodel A\n</model>";
      expect(await run(stored, "base")).toEqual({ systemPrompt: stored });
    });

    it("keeps the stored prompt when the stored prompt has two model sections", async () => {
      const stored = "<model>\nmodel A\n</model>\nmid\n<model>\nmodel A2\n</model>";
      const current = "<model>\nmodel B\n</model>";
      expect(await run(stored, current)).toEqual({ systemPrompt: stored });
    });

    it("keeps the stored prompt when the current prompt has two model sections", async () => {
      const stored = "<model>\nmodel A\n</model>";
      const current = "<model>\nmodel B\n</model>\nmid\n<model>\nmodel C\n</model>";
      expect(await run(stored, current)).toEqual({ systemPrompt: stored });
    });

    it("replaces the section in a CRLF stored prompt", async () => {
      const stored = "intro\r\n<model>\r\nmodel A\r\n</model>\r\noutro";
      const current = "base\n<model>\nmodel B\n</model>\nend";
      expect(await run(stored, current)).toEqual({
        systemPrompt: "intro\r\n<model>\r\nmodel B\r\n</model>\r\noutro",
      });
    });

    it("does not interpret replacement patterns in the current model body", async () => {
      const stored = "<model>\nmodel A\n</model>";
      const current = "<model>\nprice $& and $1 and $$\n</model>";
      expect(await run(stored, current)).toEqual({
        systemPrompt: "<model>\nprice $& and $1 and $$\n</model>",
      });
    });
  });
});
