---
# SCHEMA.md frontmatter — machine-readable contract.
# Read by the plugin's own scripts (NOT the CC settings mechanism).
# This file is config-only (D6). Detection is the `.llmwiki` marker's job.
#
# config keys are PROPOSED names (design §7-C, frozen as proposals).
# Resolution per axis (code): prompt-explicit > wiki-local config > built-in default.
# Empty value -> built-in default shown in the comment.
config:
  activation_scope: scoped     # INERT: no code acts on it; a wiki is active via the .llmwiki marker, silenced per session with wiki:off
  read_grounding:  implicit    # INERT: no code acts on it; the hook always injects the implicit read-grounding text
  write_mode:      explicit    # explicit|implicit        (empty -> explicit)
  write_autocommit: auto       # INERT: the engine invokes no git; kept for config stability
  override_scope:  operation   # INERT: no code acts on it; a value given to a command applies to that run only
  apply_fanout_k:  10          # touch pages <=K inline, >K -> per-cluster subagent (D23)
  max_count:       100         # max pages a write tx may touch (budget gate, D-a)  (empty -> 100)
  max_bytes:       10485760    # max total write bytes per tx = 10 MiB (budget gate, D-a)  (empty -> 10485760)
  # optional qmd full-text search backend (opt-in; optional-search-qmd.md). Left
  # COMMENTED so the default (index) backend applies.
  # To enable, delete the leading "# " on a line (keep the 2-space indent):
  # search_backend: index        # index|qmd  (uncomment + set qmd to enable; empty/absent -> index)
  # qmd_bin: qmd                  # qmd binary resolved via PATH (shutil.which)         (empty -> qmd)
  # qmd_page_threshold: 100       # use qmd only when page count (scan_pages) > this    (empty -> 100)

# doc_type_profiles — 7 of the 8 types seeded from compact2.md:54-89, plus mandatory `default`.
# The 8th, `transcript`, is a copy of the distillation rules the plugin owns, not a seed.
# LLM extraction covers all types for free; type-specific deterministic lint is
# use-driven and staged (v1 = transcript only). Prune/extend on the wiki side
# (the `transcript` entry excepted: see section 5).
# Each profile: { preserve: [...], rules: [...] }.
doc_type_profiles:
  paper:        # Research / technical paper (compact2.md:55-57)
    preserve: [question, thesis, method, setup, results, metrics, baselines, limitations]
    rules:
      - prefer result-supported claims over broad abstract framing
  spec:         # Specification / design doc (compact2.md:59-61)
    preserve: [purpose, components, interfaces, flow, decisions, constraints, non-goals, risks]
    rules:
      - prefer signatures and behavioral rules over full code
  runbook:      # Procedure / runbook / SOP (compact2.md:63-65)
    preserve: [purpose, preconditions, tools, permissions, steps, branches, rollback, validation, safety]
    rules:
      - keep sequence integrity
  transcript:   # Conversation transcript. Written as the wiki's articles by rules the plugin owns (agents/wiki-ingest-extract.md, "Transcript: write the wiki's articles"); they apply whatever this entry says, and this entry mirrors them.
    preserve: [what is in place now and why, what was found out and how it was checked, what happened in the subject and when, alternatives not adopted and the reason]
    rules:
      # decision floor: an unapproved claim never becomes a decision.
      - record a decision only with an explicit affirmative token from the deciding speaker (in a session transcript, only a turn headed **Human** can carry it)
      - write every line so that it is still true when read later without knowing when it was written
      - state how things are now in the present tense with the date it rests on, and name what was checked with its version when the conversation gives one
      - write what happened in the subject as a bullet line that starts with its date in the form YYYY-MM-DD, in the past tense
      - say that an alternative was not adopted in its own line next to the decision, with the reason
      - leave out what will stop being true as the work moves on (what is next, what is still open, what is failing right now); make no page about the conversation itself
      - state the raw source path in plain prose on every page; link only to a page in the catalog or in the same proposal
  incident:     # Debug / incident log / postmortem (compact2.md:73-75)
    preserve: [problem, symptoms, impact, investigation, hypotheses, tests, root cause, fixes, verification, remaining risks]
    rules:
      - distinguish fact, hypothesis, confirmed cause, workaround, permanent fix
  policy:       # Policy / contract / terms (compact2.md:77-79)
    preserve: [scope, parties, definitions, obligations, permissions, prohibitions, exceptions, durations, termination logic, ambiguities]
    rules:
      - do not resolve ambiguity by inference
  article:      # Explanatory / narrative article (compact2.md:81-83)
    preserve: [explanatory flow, major conceptual blocks, named examples, practical notes, author assessment]
    rules:
      - do not let examples dominate structure
  guide:        # Guide / roundup / walkthrough / comparison / recommendation list (compact2.md:85-88)
    preserve: [grouped items, category blocks, comparison criteria, practical details, author assessment]
    rules:
      - keep original grouping
      - when listed items are the core payload, prefer preserving the full item set
  default:      # MANDATORY (D13). Used when doc_type classification matches no seeded type.
    preserve: [main named items, decisions, outcomes, key entities, operational identifiers, definitions]
    rules:
      - generic extraction; emit a "profile candidate" note to log.md so the open set stays safe
      - do not invent missing information; use "Unknown" / "Not specified" when needed
---

# SCHEMA.md — wiki contract

This file is the per-wiki, machine-and-human-readable contract. The plugin (an
immutable engine) never rewrites it; the wiki maintainer edits it by hand. The
frontmatter above carries `config` and `doc_type_profiles`; the prose below is
the contract that ingest, query, and lint procedures must honor.

## 1. Directory contract (design §1)

A wiki-root holds:

```
<wiki-root>/
  .llmwiki            # marker (D8): { version, schema: SCHEMA.md }
  SCHEMA.md           # this file — contract prose + YAML frontmatter (config + doc_type_profiles)
  index.md            # content-oriented catalog
  log.md              # append-only, prefix convention (see §4)
  raw/                # immutable sources (LLM reads only; redacted on ingest, D16)
    <hash>.<ext>      # provenance:source (id = content-hash, D18)
    derived/<hash>.md # provenance:derived (conversation/cc-log snapshot, redacted)
    assets/           # optional images
  wiki/               # LLM-generated pages = provenance:source-tier (promoted)
    <page>.md
    derived/<page>.md # provenance:derived synthesis (un-promoted, D15); promote -> wiki/
```

Rules:
- Marker presence is the wiki activation condition.
  SCHEMA.md is config-only and is never used for detection (avoids generic-name
  misdetection).
- The marker's `schema` field is forward-compatible. SCHEMA.md is fixed for now;
  if renamed, update `.llmwiki.schema` to the new path (F-9).
- `raw/` is immutable. Content under `raw/` is read-only to the LLM; ingest writes
  it once, after redaction.

## 2. Tag axes (design §2) — 3 orthogonal axes

Pages and sources are tagged on three orthogonal axes. The trust boundary is
**location**, not a frontmatter flag.

- **provenance** — `source` / `derived`. Structured by location: `wiki/` = source
  tier, `wiki/derived/` = derived. Also mirrored in page frontmatter as a
  redundant field consistent with location. Promotion to source tier happens only
  via explicit `promote` (D15). The location is decisive for trust.
- **source_ref** (source-side origin, D12) — `{ raw_path: <relative, always>,
  external_locator?: <url|permalink> }`. Carries the citation form and re-fetch
  handle. Medium is derived from the locator (not enumerated). `raw_path` is
  ALWAYS relative; absolute paths are NEVER recorded (secret).
  **Stored in the wiki-root ledger `.llmwiki.source-ref.jsonl`, NOT in page
  frontmatter.** The ledger is append-only JSON Lines, one record per raw
  generation event, written by the engine — the same driver-written state-file
  class as `.cc-turn-ledger.jsonl`: it is journaled inside the ingest transaction
  (a rollback removes the record) and the allowlist write tool cannot reach it.
  A record holds the raw's wiki-relative path, the content hash, `provenance`,
  `derived_origin` (when present), `doc_type` (when present), the
  `external_locator` (only when one was supplied), and the record date.
  An `external_locator` is accepted only for a 3rd-party document (FE-B); a
  projection origin (cc-log / pi-log) has no external original, so supplying one
  there is a usage error, not a silently dropped value. Page frontmatter MAY
  mirror `source_ref` as an optional copy; the ledger is authoritative.
- **derived origin** (derived-side origin, D12) — closed set, three values:
  `conversation` / `cc-log` / `pi-log`.
- **doc_type** — one of: transcript, article, paper, spec, runbook, incident,
  policy, guide (unknown -> `default`, D13). Selects the extraction profile (for
  `transcript`, the plugin's own distillation rules: section 5) and the type-specific lint.
- **epistemic-status** — per-claim, in the page body, OPTIONAL enrichment (D15).
  The value space is defined by the doc_type profile (no fixed enum). NOT a safety
  mechanism — the trust boundary is location; if epistemic-status is absent, safety
  is unaffected.

Page frontmatter therefore exposes (G3): `provenance`, `derived_origin`,
`doc_type`. `source_ref` is held in the `.llmwiki.source-ref.jsonl` ledger and is
only optionally mirrored into frontmatter; `epistemic-status` lives per-claim in
the body.

For cc-log / pi-log projection transactions, both apply entrypoints set these
three root keys on every new or updated manifest page: `provenance: derived`,
`derived_origin: cc-log` / `pi-log`, `doc_type: transcript`. The transaction
sidecar is authoritative; worker scalar values are replaced, and the latest
projection transaction determines the origin. Other header lines and the body
are preserved byte-for-byte, and the resulting page counts toward the byte
budget. Manifest files, raw, ledgers, untouched pages and FE-B pages are not
normalized. The `file` verb (the two-step answer save, FE-A) writes its page under
`provenance: derived`, `derived_origin: conversation`, `doc_type: default`; a body
that already starts with a header has those three keys replaced. See `wiki/README.md` for accepted header structure and rejection
behavior; this page-header check does not parse this schema's config.

## 3. config resolution (design §3)

Each axis resolves independently (code):
1. Prompt-explicit value -> use it, for that run only (`override_scope` is INERT).
2. Otherwise the wiki-local `config` value above.
3. Empty -> built-in default (shown in the frontmatter comments).
4. Any write-bearing operation declares the resolved value + its source in one
   line before writing (D5).
5. An ingest-unit journal checkpoint is the default in all modes (D14): open the
   write-ahead undo journal before ingest, discard it on success, replay it on
   failure to restore the pre-ingest state. No git is invoked (the engine never
   commits; version the wiki yourself if desired).
6. `write_mode` controls only whether a confirmation is shown before applying
   (not whether the journal is finalized). Each run of a write-bearing command that
   skips it because of `write_mode=implicit` says so.
   These confirmations do not depend on `write_mode`: `/wiki-file --whole-session` always
   asks for approval before any page is written; `/wiki-ingest-sessions` asks before a
   `--refile` and, where it takes `--focus`, when no save target is named; a wiki-query
   filing whose content had to be produced (Trigger (2)) is shown for approval before it is
   written; and `/wiki-promote` asks before it moves a page.

> wiki-local config is read by the plugin's own script parsing this frontmatter —
> it does not depend on the CC settings mechanism.

Config key names above are PROPOSED (design §7-C); treat them as proposals.

## 4. log.md prefix convention (design §4) — grep-parseable

`log.md` is append-only. Every entry header begins at the line start with `## [`
so a parser can read it via `grep "^## \[" log.md | tail`. The fixed token shape:

```
## [YYYY-MM-DD] <op>|<provenance-or-origin> | <Title>
```

Examples (front-end dispatch):
```
## [YYYY-MM-DD] ingest|source | <Title>
## [YYYY-MM-DD] file|derived  | <Title>
## [YYYY-MM-DD] file|cc-log    | <Title>
## [YYYY-MM-DD] file|pi-log    | <Title>
```

- `ingest|source` = 3rd-party source ingest (FE-B).
- `file|derived` = conversation/filing snapshot (FE-A).
- `file|cc-log` = cc-log jsonl snapshot (FE-B').
- `file|pi-log` = pi-log jsonl snapshot (fe_pi_log).

## 5. SCHEMA.md maintenance

- SCHEMA.md is wiki-local and per-wiki (D1). The plugin engine never edits it.
- The ingest core's allowlist write tool REJECTS `SCHEMA.md`, `.llmwiki`, and
  `raw/` as write targets (D19); the LLM cannot mutate this file during ingest.
- The maintainer (a human) edits it explicitly.
- Profile pruning/extending is done on the wiki side: start from the 7 seeded types (`transcript` aside, see below),
  drop unneeded types, add types as needed. Adding a type without a type-specific
  lint still yields LLM extraction along the profile; deterministic lint follows
  use-driven. Classification matching no type degrades to `default` and emits a
  "profile candidate" to log.md, so the open set stays safe and ingest never breaks.
- The `transcript` profile cannot be changed per wiki. Transcript distillation follows
  the plugin's own rules, and rewriting the `transcript` entry does not change it; an
  older wiki's `transcript` entry is likewise not used.
- If SCHEMA.md is renamed, update `.llmwiki.schema` to the new path (F-9).
