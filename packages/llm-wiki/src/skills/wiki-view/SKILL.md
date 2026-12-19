---
name: wiki-view
description: Generate and open a browsable local view of the active wiki — pages rendered from markdown with traversable [[wikilinks]].
---

# /wiki-view

Serve a local HTML viewer for the active llm-wiki. Renders wiki/ + wiki/derived/ markdown pages on demand and turns `[[wikilinks]]` into navigable links between pages. The wiki root is resolved multi-scope (prompt>pj>workspace>cwd>child), so the CWD need not be the wiki root; pass `--root <path>` to target one explicitly.

## Step 1 — Start the wiki viewer server

The injected `[wiki-active]` context includes `llmwiki_bin_dir: <path>` and
`session_id: <sid>`. Write both values into the command below literally, in
place of `<llmwiki_bin_dir>` and `<session_id>`.

Write the background log to a **workspace-relative** file (`.llm-wiki-view.log`
in the current directory), NOT `/tmp` — under a workspace sandbox with bash
review, an absolute `/tmp/...` path resolves outside the allowed roots and the
command is blocked, whereas a relative path stays inside the (allowed) cwd:

<!-- not-exempt: backgrounding is the point of the command, so nohup + redirect + trailing ampersand cannot be removed; view --serve only reads the wiki, so it is not a source of confirmation prompts -->

```bash
nohup uv run --script "<llmwiki_bin_dir>/llmwiki-view" view --serve --sid "<session_id>" > .llm-wiki-view.log 2>&1 &
sleep 2
grep "serving" .llm-wiki-view.log | tail -1
```

This starts an HTTP server on `http://127.0.0.1:17330/` in the background and returns the server summary line. Pass `--root <path>` after `--serve` to target a specific wiki root.

This is the one command in this file that stays outside the bundled-tooling
exemption. That exemption only covers a bare invocation of the bundled script
with no shell decoration, and only over a restricted character set — the `nohup`
prefix, the log redirect, and the trailing ampersand each disqualify it. That is
fine here: `view --serve` only reads the wiki and serves it over loopback, so it
is not a source of confirmation prompts. Do not reshape it to win the exemption;
backgrounding is the point of the command.

The wiki root is resolved via `wiki_root_resolver` (prompt>pj>workspace>cwd>child). `--sid` carries this session's id, so the pj scope reads this session's own taskflow project, not whichever session wrote its state last; a session with no project assigned skips pj. If nothing resolves, the script exits 2 with `error: no wiki resolved (prompt>pj>workspace>cwd>child all empty). Pass --root <path> or run from a wiki root.` — surface that error and stop.

## Step 2 — Report

Extract the page count from the server summary line (`[wiki-view] serving <N> pages at ...`) and reply with a one-line summary:

```
wiki-view: http://127.0.0.1:17330/ — <N> pages

To stop: run /wiki-view-stop
```

Always tell the user the stop command is `/wiki-view-stop` (a dedicated skill that
kills the port-17330 listener cross-platform). Do NOT inline a raw kill command in
the reply: the viewer runs as native `uv`/`python` processes that MSYS `pkill`
cannot terminate on Windows, and a raw shell one-liner with `$` gets mangled when
relayed as prose — `/wiki-view-stop` encapsulates the correct `$`-free, per-OS
command. Do not add further commentary.
