---
name: wiki-init
description: Initialize a new LLM wiki at a chosen scope (active project, workspace, or an explicit path). Copies the contract templates into a plain directory (git-independent; the engine invokes no git). Use when the user wants to create/initialize a new wiki.
---

# /wiki-init

Create a brand-new llm-wiki. Scope selection is context-driven and interactive
(Q3); the actual generation — the template copy into a plain directory (no git;
the engine invokes none) — is done by the `llmwiki init` verb (W-c: generation
lives only there; do NOT reimplement it here). This skill RESOLVES a target root,
then calls the verb.

## Step 0 — Honor an explicit `--root` (Q4)

If the invocation carries `--root <path>` in `$ARGUMENTS`, SKIP all selection
and use that path verbatim as the target root, with scope label `prompt`. Go
straight to Step 2.

`--root <path>` is also the way to target a project OTHER than the active one
(other projects are NOT added to the selection menu — Q4).

## Step 1 — Select the scope (only when no `--root`)

First read the context for two facts:

- **taskflow active & a project is assigned?** A "wiki-active" / project context
  may be injected, or this session's own state file carries a `project` field.
  The running session's id is the `session_id:` line of an injected
  `[wiki-active]` context or the `session_id=` of a `[Progress Session]` header,
  and its state file is `_projects/_state/<session id>.json` under the first
  existing project root below. Read no other state file. If that field resolves
  to a project, taskflow is active with a pj assigned. If no session id is
  visible, treat taskflow as not active.
- Resolve the **active pj wiki path** as `<proot>/<project>/wiki/`, where
  `<proot>` is the first existing root from `$TASKFLOW_PROJECT_ROOTS` (`;`-split;
  if unset, `_projects/` in the workspace). Resolve the **workspace wiki path**
  as `<workspace-root>/_llm-wiki/`, where `<workspace-root>` is the parent of
  that project-roots container. (These are the same conventions
  `wiki_root_resolver` uses; you MAY call it to compute the candidate paths, but
  resolver never generates — generation is this skill's call to `wiki_init.py`.)

Then ask the user to choose one of these options — one multiple-choice question:

- **taskflow active AND a pj is assigned** — options:
  1. **active pj** — `<proot>/<project>/wiki/` (scope label `pj`)
  2. **workspace** — `<workspace-root>/_llm-wiki/` (scope label `workspace`)
  3. **enter a path** — ask for the path (scope label `prompt`)
- **taskflow inactive OR no pj assigned** — options:
  1. **pick a project** — scan the project-roots (`$TASKFLOW_PROJECT_ROOTS`, else
     `_projects/`) for the projects present and present them; the chosen
     project's wiki is `<proot>/<project>/wiki/` (scope label `pj`)
  2. **workspace** — `<workspace-root>/_llm-wiki/` (scope label `workspace`)
  3. **enter a path** — ask for the path (scope label `prompt`)

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn. If the question is closed without an answer or the question tool fails,
stop without initializing anything.

Do NOT add non-active projects to the active-pj branch's menu — those go through
`--root <path>` (Q4).

The selection yields a resolved target `<root>` and a `<scope>` label.

## Step 2 — Initialize (the verb does all generation)

Call the **`wiki_init` tool** with the resolved root and scope label. The tool runs
the `llmwiki init` verb through the extension's exec-bridge, which resolves the CLI
path itself — so you do NOT need an `llmwiki_bin_dir` path or the `[wiki-active]`
context here (wiki-init runs *before* any wiki is active, so that context is not
injected). The verb refuses to overwrite an existing wiki (`.llmwiki` present →
error) and copies the contract templates into the target root. It invokes no git —
the wiki is a plain directory; the shipped `<wiki root>/.gitignore` keeps a
surrounding parent repo clean if you choose to version the wiki yourself.

Call `wiki_init` with:

- `root` — the resolved absolute target wiki-root path from Step 0/1.
- `scope` — the scope label (`pj` | `workspace` | `prompt`).

If the tool reports an error (e.g. a wiki already exists at `<root>`), surface that
error verbatim and stop — do NOT attempt to overwrite or repair anything yourself.

## Step 3 — Report

Relay the script's report (created wiki-root, scope) as a short summary, then
point at the next step:

```
wiki initialized at <root> (scope: <scope>)

Next: /wiki-view to browse it, /wiki-file to keep the latest exchange (distilled), or /wiki-ingest-docs to add a document.
```

Do not add further commentary.
