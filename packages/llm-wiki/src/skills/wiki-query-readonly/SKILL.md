---
name: wiki-query
description: Answer questions from the active LLM wiki, read-only. Use when a wiki is active (a "wiki-active" context is injected) and the user asks about content the wiki may hold, asks to look something up, recall a decision, find a page, or summarize what is known. Searches `wiki/` and `wiki/derived/` with the wiki_search tool and cites every claim by page path. This session cannot write to the wiki.
---

# wiki-query (read-only)

Answer the user's question by grounding it in the active wiki. This session reads the wiki and
never writes it: there is no filing, no ingest and no page edit here. If the user asks to file or
save an answer, say that this session cannot write to the wiki and stop.

## Step 0 — Check that a wiki is active

The injected context must carry a `[wiki-active]` block:

```
active wiki: <root> (scope: <scope>)
```

Without that block the wiki is not active in this session: no wiki resolved for this working
folder, the wiki root is outside the folders this session may read, or the wiki is toggled off.
Report that this command requires an active wiki (open the wiki root folder itself and retry, and
send `wiki:on` first if it was toggled off) and STOP. Do not guess a root: a path you find yourself
can belong to a different wiki. To check which wiki the session reads, call `wiki_resolve_root`.

## Step 1 — Look the wiki up with wiki_search

Ground every answer in BOTH `wiki/` (source tier) and `wiki/derived/` (derived tier). Call the
`wiki_search` tool and nothing else to find pages. Put into `q` the distinctive words the pages
would contain (nouns, identifiers), separated by spaces; Japanese and English spellings may be
mixed. Leave `root` out to search the active wiki; `k` changes how many pages come back (default 10).

It reads the page bodies and returns the best matches first, one block per page:

```
<tier> <rel_path>
  matched <m>/<n>: <term>, <term>
  L<line> [<section heading>]: <matching line>
```

`<rel_path>` is relative to the wiki root: Read it as `<wiki root>/<rel_path>` with the Read tool.
Choose by the matching lines and the section headings, then Read the pages that look relevant,
from both tiers.

No match (`[search] no page matched`): query again with other words (synonyms, the other
language) once or twice; if there is still no match, say that the wiki has no page on it. A tool
error that says the wiki is off, the root is outside the readable folders, or the search backend
is not available in this session is final: report it and do not look for another way in.

Do not look for pages any other way: do not grep (grep, egrep, fgrep, rg, findstr, Select-String
or `git grep`) the wiki, and do not list its pages with `find`, `ls` or a glob and Read them by
guessing their names.

## Step 2 — Answer with path-citations; the path IS the tier

Cite every claim by the source page's `rel_path`. The path itself signals the tier —
`wiki/<page>.md` is source, `wiki/derived/<page>.md` is derived — so you surface the tier from the
path and add no separate tier rule. A claim grounded only in a `wiki/derived/` page is derived
synthesis (not yet source-tier); say so by its path. Do not present derived content as
source-tier fact.

A matched line that starts with a date records something that happened on that day, and a date in
parentheses is the day the statement was decided or checked. When you rely on a dated statement,
show its date. A line that says an alternative was not adopted is never the decision that was
taken: do not present it as one.
