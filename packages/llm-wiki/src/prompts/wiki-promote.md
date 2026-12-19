---
description: Promote a derived synthesis page to source tier (wiki/derived/X.md → wiki/X.md) — a code-driven move + inbound link-rewrite, gated on explicit human approval and a contamination check. Usage `/wiki-promote <wiki/derived/X.md> [--root <path>]`.
---

# /wiki-promote

Arguments: `$ARGUMENTS` (a single `wiki/derived/X.md` path, plus an optional
`--root <path>` override).

## Resolve the wiki root (multi-scope; do NOT hardcode the CWD)

The wiki root is **resolved**, not assumed to be the CWD. Resolve it via
`wiki_root_resolver` (scopes: prompt>pj>workspace>cwd>child), honoring an explicit
`--root <path>` from `$ARGUMENTS` as the top override (Q4). Parse `--root <path>`
out of `$ARGUMENTS` first (separate from the `wiki/derived/X.md` path argument);
pass it as `prompt_root`, else pass nothing.

> **How to write every command in this file.** Send it as ONE line starting at the
> very beginning of the line, with each `<...>` replaced by its literal value —
> never a shell variable, never a line continuation. Before sending, check that no
> `<` or `>` is left in it, and that `<wiki root>` is byte-for-byte the root you
> reported above. A root that happens to name a *different* real wiki is written
> to without any error.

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
(scope: ...)`). Every later step uses that same root (a `.llmwiki` marker is
enforced by `marker.detect` in Step 1).

## THE ONE UN-DROPPABLE INVARIANT (read first; highest salience)

> **derived→source promotion happens ONLY via `promote.promote` (move, not copy;
> code-driven link-rewrite) AFTER explicit human approval, and a contaminated
> derived page is never promoted.** (05-plan §4.5; design D15/D20; gitless-journal-transaction.md.) You do NOT
> hand-edit pages to simulate the move — the code does the move, the
> provenance-flip, and the inbound link-rewrite.

This is the only sanctioned cross-namespace (derived→source) transition. No
`promote.promote` call may run before the human approves.

## Step 1 — Resolve config and DECLARE (D5; 05-plan §4.5)

Promote is write-bearing, so emit the one-line resolved-value declaration BEFORE
the move:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" declare "<wiki root>"
```

The `declare` verb detects the marker, resolves every config axis, and prints the
one-line resolved-value declaration `[wiki] write_mode = <value> (<source>)` (the
D5 announcement REQUIRED before the move). It is read-only — no move, no write.
Echo that line. If it prints `NOT-A-WIKI` (exit 2), stop.

## Step 2 — Present candidate + contamination, then get human approval

Show the candidate page and run the contamination check. `detect_contamination`
flags inline transclusion of derived content / an explicit `<!-- derived-inline -->`
marker — a contaminated page CANNOT be promoted (a source page may reference
derived by link only, D20):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" promote-check "<wiki root>" "<derived rel path>"
```

The `promote-check` verb is **read-only — it does NOT move** (it imports only
`derived_to_source_path` / `detect_contamination`, never `promote.promote`). It is
the pre-approval preview: it prints `dest: <wiki/X.md>` and
`contamination: <reasons-list>` (a non-empty list means the page CANNOT be
promoted). No file is touched here.

Present to the user: the candidate path, the destination (`wiki/X.md`), and the
contamination result. If contamination is non-empty, STOP — report that the page
cannot be promoted until the inline-derived content is removed.

If clean, ask the user to approve the move — one multiple-choice question: "Promote
`wiki/derived/X.md` → `wiki/X.md`? This moves the file and rewrites inbound
references." with the choices `Yes, promote` and `No, cancel`.

If your environment gives you a tool for asking the user multiple-choice questions, ask
with that tool. If it does not, ask in the chat: print the question and the choices, then
end your turn.

Proceed only on explicit approval: the user picks `Yes, promote`, or a free-text answer to
the question (or, when you asked in the chat, the user's next message) plainly approves
this. Anything else cancels: `No, cancel`, an answer that does not plainly approve, an
answer that adds conditions, the question closed without an answer, or the question tool
failing. On a cancel, report that nothing was moved and stop.

Do NOT proceed without an explicit yes. (05-plan §4.2: human-approval-precedes-move.)

## Step 3 — Run the deterministic promote INSIDE the transaction

Only after approval, run the move inside the single file-journal transaction so a
failed promote rolls back cleanly (the move + inbound rewrites are journaled):

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" promote "<wiki root>" "<derived rel path>" "<log title>"
```

The `promote` verb runs the deterministic move INSIDE the single file-journal transaction:
`promote.promote` (move + flip provenance + rewrite inbound refs), then index
regenerate and a `promote`/`source` log append — exactly the Step3 work, and ONLY
reachable here, after the human approval above. The third argument is the log title
and is **optional** — drop it entirely (do not pass an empty string) and it defaults
to the relative path. On success it prints `promoted -> <dest_rel>` and
`rewritten: <paths>`.

`promote.promote` raises `PromoteRejected` on a non-derived source, missing file,
derived contamination, or an existing destination — surface the reason. Report the
new `dest_rel` and the rewritten inbound paths to the user.
