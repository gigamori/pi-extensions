# wiki/ — generated pages (design §1, D7/D15)

LLM-generated pages. Location is the trust boundary (D15).

- `wiki/<page>.md` — provenance:source tier (promoted). Citable as external fact.
- `wiki/derived/<page>.md` — provenance:derived synthesis, un-promoted. Promotion
  to source tier is `wiki/derived/X` -> `wiki/X` via explicit `promote`
  (move + inbound link-rewrite + human approval; copy is not used).

Cross-namespace flow is forbidden (D20): derived-origin edits land only in
`wiki/derived/`. A source page may reference derived pages by link only — never
inline them.

Page frontmatter exposes the tag axes (design §2):

```yaml
---
provenance: source            # source | derived (mirrors location, D15)
doc_type: spec                # transcript|article|paper|spec|runbook|incident|policy|guide | default
---
```

For cc-log / pi-log projection transactions, `apply-finish` and granular
`ingest-apply` insert or replace these root keys on every new or updated page:

```yaml
---
provenance: derived
derived_origin: cc-log
doc_type: transcript
---
```

Pi-log uses `derived_origin: pi-log`. The values come from the transaction
sidecar, not the worker; when both origins update one page, the latest transaction
wins. The manifest itself is unchanged. Other header lines and all body bytes
(including LF/CRLF and trailing newlines) are preserved. The final page, including
these three lines, counts toward the byte budget. Untouched pages are not
backfilled; raw, ledgers and FE-B pages are not normalized. The `file` verb (FE-A) writes
its page under `provenance: derived`, `derived_origin: conversation`,
`doc_type: default`, and rejects an unreadable header as `page_frontmatter`.

### Accepted projection-page frontmatter

A header opens only at byte 0 with an exact `---` line and closes at the first
exact `---` line; LF or CRLF must be consistent within the header. With no header,
code adds one without stripping the body. A leading BOM, ambiguous fences,
unclosed headers, directives, document terminators, disallowed control characters,
TAB-led lines, duplicate root keys or unclassifiable root lines are rejected.
Plain root keys match `[A-Za-z_][A-Za-z0-9_.-]*`; one-line quoted keys are also
accepted except quoted spellings of the three code-owned axes.

Only the three root axes must have single-line scalar values (empty, plain or
closed single/double quotes, optionally followed by a comment). Collections,
block scalars, anchors, aliases, tags and continuation lines on those axes are
rejected. Other keys' values are opaque: flow values, quotes, anchors, nested
content, block scalars and arbitrary space indentation are retained unchanged,
not YAML-validated. Indentless sequence elements belong to the preceding root
key only when its value is empty. Nested `doc_type` or `provenance` lines are not
root axes. Comments and blank lines are retained; after the closing fence the
body is not parsed.

A rejected page gives `page_frontmatter` with the manifest entry, path, line and
reason code, never the rejected value. Missing/invalid transaction origin, a CLI
origin mismatch or projection doc_type other than transcript gives
`transaction_metadata`, even for an empty manifest; FE-B also checks origin.
Compound `apply-finish` checks every candidate before the first page write and
rolls back the whole transaction on either gate (exit 1, `rolled_back: true`).
Granular `ingest-apply` rejects without writes or a receipt for that call (exit 1)
but leaves the transaction open: its orchestrator must call `finish fail` to
restore any earlier cluster, raw and ledger writes. A call that carries a cluster
ordinal is also rejected, with gate `cluster_pageset`, when it has a page outside
that planned cluster.

`source_ref` (the source-side origin, D12 — the relative `raw_path` plus an
optional `external_locator` url/permalink) is **not** a required frontmatter
field. The engine records it in the wiki-root ledger
`.llmwiki.source-ref.jsonl`: append-only JSON Lines, one record per raw
generation event, written inside the ingest transaction (a rollback removes it)
and out of reach of the allowlist write tool. Absolute paths are never recorded.
A page MAY mirror `source_ref` into its own frontmatter as an optional copy; the
ledger is authoritative.

`epistemic-status` is per-claim in the body (optional enrichment, D15), with a
value space defined by the doc_type profile — not a frontmatter field.
