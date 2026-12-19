---
description: Lint the active LLM wiki — deterministic graph/index checks plus a transcript-only type-specific lint (v1), reported as a prioritized "next questions" list. Read-only; never writes. Usage `/wiki-lint [--root <path>]`.
---

# /wiki-lint

Arguments: `$ARGUMENTS` (an optional `--root <path>` override).

Explicit, read-only lint of the active wiki.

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

## Step 1 — Run deterministic graph / index checks

Run the `lint` verb. Lint is read-only. Read its output off the tool result — you
pass it on verbatim in Step 2, so do NOT capture it into a shell variable (each
bash call is a fresh shell; a variable set here would not exist in the next one,
and a captured stdout is one you cannot read).

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" lint "<wiki root>"
```

## Step 2 — Dispatch wiki-lint agent

Invoke the Agent tool with `subagent_type: wiki-lint` (bare name — pi resolves agents by exact
frontmatter `name`; a `llm-wiki:`-prefixed name is UNRESOLVED (exit 1), unlike CC's namespaced
dispatch — do NOT re-introduce the prefix on a re-sync), passing the resolved
wiki root and the full `lint` output from Step 1 as literal text (the subagent
runs in its own session and shares no shell state with you).

The agent reads transcript page bodies (using the read tool only), identifies candidate
decision claims (a present-tense statement resting on the date it was decided, or a dated
line recording a decision taken), and returns:
- Graph/index findings synthesis
- A `---CANDIDATES---` delimited block containing a JSON array of
  `{"span": ..., "speaker": ...}` objects for the floor-check

## Step 3 — Run floor-check with the agent's candidates

From the agent's response, extract the JSON array between the `---CANDIDATES---`
markers. If the markers are absent or the array is `[]`, skip this step.

Pipe the candidates to the `floor-check` verb. Lint is read-only; this verb only
detects violations, it does not write anything.

<!-- not-exempt: floor-check reads the candidate array on STDIN, so the pipe cannot be removed; read-only, so it is not a source of confirmation prompts -->

```bash
printf '%s' '<the JSON array from the ---CANDIDATES--- block>' \
  | uv run --script "<llmwiki_bin_dir>/llmwiki" floor-check
```

This is the one command in this file that keeps a pipe: the verb reads the
candidate array on STDIN, so it cannot be written as a single bare command. That
is fine here — `floor-check` is read-only, so it is not a source of confirmation
prompts. The verb prints `FLOOR-VIOLATION <gate> :: <span>` for every
non-admissible span.

Every `FLOOR-VIOLATION` line is a decision-floor flag: the span lacks an explicit
affirmative token from the deciding speaker. A distilled page does not quote the
approval, so a flag alone does not show that the decision was unapproved: check the
approval in the raw transcript the page names (`raw/derived/…`) before relying on the
line as a decision. A claim that was never approved is not written as a decision. This
check DETECTS violations after the fact — it does not stop or prevent any write.

## Step 4 — Report

Relay the agent's synthesis first. Then append any `FLOOR-VIOLATION` lines from
Step 3 (if any), clearly labeled as `Floor-check violations:`. If there are no
violations, note that none were found.
