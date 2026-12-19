---
description: Rebuild the optional qmd full-text search index for the active LLM wiki (writes only under <root>/.qmd/; never touches wiki pages). No-op when search_backend is not qmd or qmd is absent. Usage `/wiki-reindex [--root <path>]`.
---

# /wiki-reindex

Arguments: `$ARGUMENTS` (an optional `--root <path>` override).

Explicit, front-loaded rebuild of the optional external **qmd** search index
(optional-search-qmd.md S5 / DD1). This is the manual counterpart to the
lazy-on-query refresh: it builds/refreshes qmd's project-local index once so the
next `search` is fast. It is **read-only with respect to wiki pages** — it writes
ONLY under `<wiki root>/.qmd/`, outside the two code gates (R10), so there is no
resolved-value declaration (D5 applies only to page writes).

## Resolve the wiki root (multi-scope; do NOT hardcode the CWD)

The wiki root is **resolved**, not assumed to be the CWD. Resolve it via
`wiki_root_resolver` (scopes: prompt>pj>workspace>cwd>child), honoring an explicit
`--root <path>` from `$ARGUMENTS` as the top override (Q4). Parse `--root <path>`
out of `$ARGUMENTS` first; pass it as `prompt_root`, else pass nothing.

> **How to write every command in this file.** Send it as ONE line starting at the
> very beginning of the line, with each `<...>` replaced by its literal value —
> never a shell variable, never a line continuation. Before sending, check that no
> `<` or `>` is left in it.

### If there is no `[wiki-active]` block — STOP

Your context carries no `[wiki-active]` block. That means the wiki is NOT active
in this session: the extension resolved no wiki for this working folder, or the
wiki is toggled off. Do not improvise. Report that this command requires an
active wiki — open the wiki root folder itself and retry (`wiki:on` first if it
was toggled off) — and STOP. Do NOT search for the `llmwiki` binary or guess a
root: a path you find yourself is not the one the extension resolved and can
belong to a DIFFERENT wiki. This applies to the `--root` override below too —
its command needs `<llmwiki_bin_dir>` from that same block, so it cannot run
without it either.

### No `--root` override (the normal case) — run nothing

The injected `[wiki-active]` context already carries both values you need:

```
active wiki: <root> (scope: <scope>)
llmwiki_bin_dir: <path>
```

The extension produced that line by running this same `resolve-root` for this
session before your turn started, so resolving again here would only repeat it.
Take the root and the scope from that block.

### With a `--root <path>` override — resolve, then read the two lines

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"
```

Success prints **one value per line**: the root on line 1, the scope on line 2.
A non-zero exit (`NO-WIKI`) means nothing resolved — report that this command
requires an active wiki (pass `--root <path>` or run from a wiki root) and STOP.

**Before acting, show the user the resolved root and scope** (`active wiki: <root>
(scope: ...)`).

## Rebuild the qmd index

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" reindex "<wiki root>"
```

Check that `<wiki root>` is byte-for-byte the root you reported above before you
send this — it is a write path, and a root that happens to name a *different*
real wiki would be written to without any error.

The `reindex` verb is **no-op-safe** and never crashes:

- `search_backend` is not `qmd` (the default `index`) → it prints
  `[reindex] search_backend=index (not qmd); nothing to reindex` and exits 0.
  (Set `search_backend: qmd` in the wiki's `SCHEMA.md` config to enable qmd.)
- `search_backend=qmd` but the `qmd` binary is not on PATH → it prints
  `[reindex] … not on PATH; skipped` and exits 0 (install qmd first).
- `search_backend=qmd` and qmd present → it runs `qmd init` (project-local
  `.qmd/`), `qmd collection add <root>/wiki` (the `wiki/` subtree only; `raw/` is
  never indexed), `qmd embed` (vectors for the hybrid query engine), then
  `qmd update`. The FIRST run downloads qmd's on-device models (~GB) and has no
  time limit — it scales with the wiki and can take many minutes. Paying it here
  is the point: otherwise the next `search` builds the index inline, unbounded,
  while the user waits. Idempotent: re-running only refreshes changed pages.

Relay the verb's output line to the user. Note that qmd artifacts live entirely
under `<wiki root>/.qmd/` — the shipped `.gitignore` excludes `.qmd/` (it can be
GBs) so a user who versions the wiki never commits the index. No wiki page,
`SCHEMA.md`, `.llmwiki`, or `raw/` content is read for writing or modified.
