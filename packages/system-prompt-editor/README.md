# @gigamori/pi-system-prompt-editor

Pi coding agent extension: edit and override the session system prompt via the `/systemprompt` command.

## What it does

- Registers a `/systemprompt` command that opens the host editor (`ctx.ui.editor`), prefilled with the current override or — if none is set — the base system prompt (`ctx.getSystemPrompt()`).
- The edited text overrides the system prompt for the current session, applied on every `before_agent_start`.
- On every `before_agent_start`, if both the edited text and the freshly built system prompt (`event.systemPrompt`) contain exactly one `model` section (`<model>`, one line, `</model>`, each tag at the start of a line), the edited text's section is replaced with the current one so a model switch is not masked by the saved prompt. Otherwise the edited text is returned unchanged.
- Override state is per-session and in-memory only; it is cleared on `session_shutdown` (not persisted across sessions).

## Host requirements

Host-neutral — imports no editor or OS API. The host supplies the editor delegate through `ctx.ui.editor`. Peer dependency: `@earendil-works/pi-coding-agent`.

## Entry

`./index.ts` — loaded directly (no build step).

## License

MIT — see [LICENSE](LICENSE).
