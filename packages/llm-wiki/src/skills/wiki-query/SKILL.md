---
name: wiki-query
description: Answer questions from the active LLM wiki. Use when a wiki is active (a "wiki-active" context is injected, or the CWD has a `.llmwiki` marker) and the user asks about content the wiki may hold, asks to look something up, recall a decision, find a page, or summarize what is known. Reads both `wiki/` and `wiki/derived/` and cites every claim by page path. Read-only by default; files an answer only when the user explicitly asks to file/save it.
---

# wiki-query

Answer the user's question by grounding it in the active wiki. This skill is
read-only by default; it writes ONLY on an explicit filing trigger — either a
marker-derived filing directive (mandatory, no confirmation) or a natural-language
explicit ask (see the last section).

## THE ONE UN-DROPPABLE INVARIANT (read first)

> **query never writes except on an explicit filing instruction, and every answer
> is grounded in BOTH namespaces with path-encoded-tier citations.** (05-plan §2.5;
> design D22/D3.) Read is implicit (no gate); write is explicit and independent —
> never let an implicit read leak into an implicit write.

## Step 0 — Resolve the wiki root (multi-scope; do NOT hardcode the CWD)

The wiki root is **resolved**, not assumed to be the CWD, and it MUST be the
SAME active wiki the marker hook keyed its filing directive off. Resolve it via
`wiki_root_resolver` (scopes: prompt>pj>workspace>cwd>child), honoring an explicit
`--root <path>` if the user passed one as the top override (Q4). Parse
`--root <path>` out of the request first (it is NOT a `key=value` axis); pass it
as `prompt_root`, else pass nothing. Do this **before any use of the root** below
(Steps 1–3) — including the `search` call in Step 1.

> **How to write every command in this file.** Send it as ONE line starting at the
> very beginning of the line, with each `<...>` replaced by its literal value —
> never a shell variable, never a line continuation. Before sending, check that no
> `<` or `>` is left in it, and that the root you wrote matches `active wiki:`
> exactly.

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

That root is the **authoritative** one for this turn: the extension resolved it
with this session's id, so it beats any re-resolution you could run here (a bash
`resolve-root` with no `--sid` skips the project scope and can pick a different
wiki when concurrent sessions are open on different projects).

### With a `--root <path>` override — resolve, then read the two lines

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" resolve-root --root "<the --root value>"
```

Success prints **one value per line**: the root on line 1, the scope on line 2.
A non-zero exit (`NO-WIKI`) means nothing resolved — report that this skill
requires an active wiki (pass `--root <path>` or run from a wiki root) and STOP.

The filing in Step 3 MUST write to this SAME root — the marker hook keyed its
directive off this active wiki, so carrying the root through unchanged is what
makes the filing land in the wiki the hook decided.

## Step 1 — Retrieve pages across BOTH namespaces (D22; 05-plan §2.1 step 1)

Ground every answer in BOTH `wiki/` (source tier) AND `wiki/derived/` (derived
tier). Look the wiki up with the `search` verb and with nothing else. Put into
`--q` the distinctive words the pages would contain (nouns, identifiers), separated
by spaces; Japanese and English spellings may be mixed:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" search "<wiki root>" --q "<distinctive words>"
```

`search` reads the page bodies and prints the best matches first, at most the top 10
(`--k N` changes the count). One block per page (tier decided in code via
`wiki_index.tier_of(path)`, never guessed):

```
<tier> <rel_path>
  matched <m>/<n>: <term>, <term>
  L<line> [<section heading>]: <matching line>
```

`<rel_path>` is relative to the wiki root: Read it as `<wiki root>/<rel_path>`.

`search` dispatches the backend INTERNALLY (DEC-3), so you always call this one
verb regardless of config, and the output shape is the same either way:

- **`search_backend=index` (default):** a content search over the pages of `wiki/`
  and `wiki/derived/`, ranked by how many of your words a page matches and how rare
  those words are across the wiki.
- **`search_backend=qmd` (opt-in, large wikis):** the same blocks in the order of
  the external qmd full-text backend (optional-search-qmd.md). A one-line
  `[search] …` notice on stderr means qmd was unavailable/degraded and the verb fell
  back to the content search — treat the output as the default case. A steady-state
  qmd query is bounded (30s, after which it degrades). **The FIRST qmd-backed query
  is not bounded.** If `/wiki-reindex` was never run, that query builds the index and
  embeddings inline (one-time, ~GB models): the cost scales with the wiki and can
  block for many minutes with no ceiling — deliberate, since cutting it off would
  abort the build rather than speed it up. Run `/wiki-reindex` beforehand to pay it
  out of band.

Choose by the matching lines and the section headings, then Read the pages that
look relevant with the Read tool, from both tiers. Searching never writes: the
read-only invariant is unchanged.

No match (empty stdout, `[search] no page matched` on stderr): query again with other
words (synonyms, the other language) once or twice; if there is still no match, say
that the wiki has no page on it. A `--q` with no searchable word exits 64 (usage error):
put nouns or identifiers into it.

Do not look for pages any other way: do not grep (grep, egrep, fgrep, rg, findstr,
Select-String or `git grep`) the wiki, and do not list its pages with `find`, `ls` or a
glob and Read them by guessing their names. Nothing on Pi blocks such a call, so this
rests on you following it.

## Step 2 — Answer with path-citations; the path IS the tier (D22)

Cite every claim by the source page's `rel_path`. The path itself signals the
tier — `wiki/<page>.md` is source, `wiki/derived/<page>.md` is derived — so you
surface tier *from the path* and add no separate tier rule. A claim grounded only
in a `wiki/derived/` page is derived synthesis (not yet source-tier); say so by
its path. Do not present derived content as source-tier fact.

A matched line that starts with a date records something that happened on that day, and a
date in parentheses is the day the statement was decided or checked. When you rely on a
dated statement, show its date. A line that says an alternative was not adopted is never
the decision that was taken: do not present it as one.

## Step 3 — File the answer on an explicit filing trigger

> **filing-is-explicit-only.** Do NOT write unless filing is explicitly
> triggered. Read being implicit never implies write. There are exactly TWO
> explicit triggers (below); absent both, this skill stays read-only.

### Trigger (1) — marker directive present → MANDATORY, no confirmation (plan §3 B-2, §0 M-d/M-e)

If a `[llm-wiki:file]` filing directive is present in your injected context (the
hook emits it deterministically when the prompt carries the inline marker
`llm-wiki:file[=<page-slug>]`; the directive says "you MUST file the answer via
the FE-A path … this is mandatory, not optional"), then filing is **mandatory**:

- File the answer via the FE-A path below WITHOUT re-judging whether to file —
  the decision is already fixed by the marker. Do not weigh it against the
  read-only default.
- File WITHOUT any confirmation: marker operations are explicit-by-definition and
  are excluded from all confirmation paths, including the `write_mode` pre-apply
  confirmation (plan §0 M-d). The safety envelope itself is NOT skipped (only the
  confirmation is) — see below.
- Page name: if the directive carries a slug, the page name is **fixed** to
  `wiki/derived/<slug>.md` — do NOT choose it yourself. If the directive gives no
  slug, **generate** the page name from the answer content (plan §0 M-e; this part
  is non-deterministic by design, L-a).

### Trigger (2) — natural-language explicit ask

When (and only when) the user explicitly asks in natural language to
file/save/record this answer (05-plan §2.2), file it. The marker directive is an
ADDITIONAL deterministic trigger, not a replacement for it. Whether you ask first depends
on where the page content comes from, and never on `write_mode` — this trigger does not
read it.

**An answer already shown.** When the content to save is the very answer the user read in an
earlier turn (the second step of the two-step use: ask for the summary and read it, then ask
for that answer to be saved), file it as it stands, without asking.

**No pre-apply confirmation for an answer already shown — deliberate, not an oversight.** The
write-bearing commands (`/wiki-file`, `/wiki-ingest-docs`, `/wiki-ingest-sessions`) DO ask before
applying when `write_mode=explicit`, because there the user chose to file but never saw
what pages the LLM would author. Here the situation is different in the one way that
matters: the user is asking for THIS answer — already on screen, already read — to be
saved. The content is pre-approved by construction; only the page NAME is generated (L-a),
and that alone does not warrant a gate. Re-asking "shall I save the thing you just asked me
to save?" is friction without a decision behind it. Residue is at the same level D9 already
accepts. The D5 declaration line is still emitted, and the full safety envelope (redaction
→ write-tool location gate → single transaction) is unchanged.

**Content you have to produce.** If the request also asks you to produce the content —
summarize, combine, rewrite or mark it — show the exact page content and write only after
explicit approval. The user has not read that content yet, so this is the gate that the
already-read case does not need.

- Show the page content exactly as it would be written, with the page name and title. Write
  it so that it is still true when read later: a statement of how things are now in the
  present tense with the date it rests on, something that happened as a line that starts
  with its date (`- YYYY-MM-DD: `), an alternative that was not adopted said to be so next
  to the decision with the reason; leave out what will stop being true as the work moves on
  (what is next, what is still open).
- Ask one question with the choices `Yes, file it` and `No, cancel`. If your environment
  gives you a tool for asking the user multiple-choice questions, ask with that tool. If it
  does not, ask in the chat: print the page content, the question and the choices, then end
  your turn (no transaction is open at this point, so waiting is safe).
- Proceed only on explicit approval: the user picks `Yes, file it`, or a free-text answer
  (or, when you asked in the chat, the user's next message) plainly approves. Anything else
  cancels: `No, cancel`, an answer that does not plainly approve, an answer that adds
  conditions, the question closed without an answer, or the question tool failing. On a
  cancel write nothing, and do not re-ask or retry around it.
- Once approved, write exactly the content you showed, through "Filing execution" below.

### Filing execution (identical for BOTH triggers; unchanged)

On either trigger, the filing path is FE-A → allowlist write tool
(`origin="derived"`) → single transaction, landing in `wiki/derived/` (it reuses
the ingest write-envelope — no new write seam; D20, §5/R10). FIRST emit the
one-line resolved-value declaration (D5) — still emitted for the record even on
the marker trigger (only the confirmation is skipped, not the safety envelope;
plan §0 M-d, §3 B-3) — THEN write. For the marker trigger with a fixed slug, use
that slug as `<page>`; otherwise generate `<page>` from the answer:

The `file` verb performs the whole FE-A filing path: it FIRST emits the D5
resolved-value declaration line, then runs FE-A on the answer text (redaction +
content-hash dedup, `provenance:derived`); on a content-hash dedup hit it prints
`dedup no-op` and exits without writing; otherwise, inside a single transaction, it
writes the `raw/derived/<hash>.md` provenance snapshot AND the **redacted** page
(origin `derived`, landing under `wiki/derived/`), surfaces any `redaction-flags`
for the human gate, regenerates the index, and appends the log. Pass `<page>` (the
resolved `wiki/derived/<slug>.md` for the marker trigger, else the page name you
generated from the answer) and `<title>`.

Hand the body over in **two steps**, not through a pipe.

**Step 3a — write the body to a temp file with your file-writing tool.** Not with
bash: a shell redirect (`> file`) or heredoc is exactly the shape that draws a
confirmation prompt, so writing the body through bash would just move the prompt one
command earlier.

- Name it `llmwiki-body-<slug>.md`. **The `llmwiki-body-` prefix is required** — the
  `file` verb deletes the temp file after reading it, and it only does so for that
  name (an unguarded delete of a caller-supplied path would remove any file handed
  to it by mistake).
- Put it in the working directory, **not under the wiki root**. It holds the answer
  text *before* redaction.

**Step 3b — file it.** One line, no pipe:

```bash
uv run --script "<llmwiki_bin_dir>/llmwiki" file "<wiki root>" "wiki/derived/<page>.md" "<title>" --content-file "<the llmwiki-body-... path>"
```

`file` reads the body from that path instead of STDIN and **deletes the temp file**
once it has read it, so there is no cleanup step for you to run and no pre-redaction
text left behind.

**The delete happens as soon as the body is read — before the filing can fail.** So when
this command fails, the temp file is already gone, and a retry must start from Step 3a,
writing the body out again; do not retry Step 3b alone, and do not fall back to a pipe.
You still hold the answer text, so re-writing it costs nothing. Two refusals are NOT
retried, because a retry cannot change them (see after the next paragraph):
`REJECTED exists` and `REJECTED page_frontmatter` — ask the user first. For every other
error (`NOT-A-WIKI`, a transaction failure, or `NO-CONTENT-FILE` because the path was
wrong), retry from Step 3a; a `budget` or `cross_namespace` refusal is handled as the last
paragraph of this step says.

(The STDIN form — `printf '%s' '<body>' | uv run ... file <root> <page> <title>` —
still works and is unchanged, but it draws a confirmation prompt under a workspace
sandbox with shell review, because a pipe puts the command outside the bundled-tooling
exemption. Use the two-step form above.)

The verb echoes the `[wiki] write_mode = <value> (<source>)` line first (D5). It
honors `WriteRejected` exactly as the ingest apply-worker does — on rejection it
prints `REJECTED <gate> <reason>` and re-raises (budget → route to the human
gate; cross_namespace → keep the target under `wiki/derived/`). Never promote here.

`exists` (stdout `REJECTED exists page already exists: <rel_path>; nothing was written; ask
the user before running file again`, exit 1) → a page with that name is already in the wiki,
and nothing was written. Tell the user and let them choose. One way keeps the answer as they
read it: save it under another page name they give. The other hands it to
`/wiki-file --last=<N>`, with N reaching the exchange that holds the answer: it writes that
exchange up again and decides from the conversation whether to update the existing article or
write another page. A `[llm-wiki:file]` directive is met by the attempt you just made; it does
not call for another `file` under a name you make up. Do not run `file` again on your own.

`page_frontmatter` → the answer begins with a `---` block that is not a readable page header,
and nothing was written. Tell the user; do not change the answer to get past it.
