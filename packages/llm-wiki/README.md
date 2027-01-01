# llm-wiki pi extension

This README is for developers of the package. To learn how to use llm-wiki, read
[the llm-wiki page of the pi-studio manual](https://github.com/gigamori/pi-studio/blob/main/docs/manual/en/llm-wiki.md)
([Japanese](https://github.com/gigamori/pi-studio/blob/main/docs/manual/ja/llm-wiki.md)).

## Common layer provenance

- Source: `ai-agent-toolkit/plugins/llm-wiki/`
- Sync commit: `328ab0a` ("fix(llm-wiki): remediate full-plugin-review findings
  (P1-P11)") — partial re-vendor on top of the `53292e1` provenance below. Only the
  V-layer (Python) subset applies to pi (P layer — prompt/hook — is CC's own
  surface; pi's `src/` TS adapter + prompt/agent files are hand-ported per-gap, not
  copy-ruled). Applied:
  - `llmwiki/cli.py`, `llmwiki/ingest/redaction.py`, `llmwiki/ingest/ingest_driver.py`,
    `llmwiki/ingest/apply_finish.py`, `llmwiki/write/write_tool.py` — bit-for-bit
    re-vendored (verified via `git hash-object` blob-SHA comparison against
    `328ab0a`, 5/5 match).
  - `tests/test_redaction.py`, `tests/test_apply_finish.py`, `tests/test_write_tool.py`,
    `tests/test_cli_exit_codes.py`, `tests/test_enumerate.py` — bit-for-bit
    re-vendored (5/5 hash match, same method).
  - `tests/test_ingest_driver.py`, `tests/test_file_verb.py` — NOT bit-for-bit (both
    files carry pi-specific test content beyond CC's scope); the new P3
    (`.jsonl` auto-kind gate) and P6 (`plan-fanout` `manifest_paths`) verification
    cases, and P5 (`file`-verb byte-budget enforcement) cases, were ported
    individually instead.
  - Two boundary-contract changes carried by the re-vendor: the rc2 sentinel class
    gained three new conditions (jsonl-kind-gate refusal, `abort` ownership-mismatch,
    `promote-check` missing-file) and `floor-check` malformed-JSON now maps to 64;
    `plan-fanout` stdout gained a `manifest_paths` key (1:1 with `clusters`) that
    pi's TS layer does not consume (Stage2 pipes the manifest via STDIN, not by
    path) — `src/prompts/wiki-ingest-docs.md` (then still named `wiki-ingest.md`) and
    `wiki-ingest-sessions.md` note this.
  - Not applicable to pi (verified, not ported): the P1 `ingest-apply`→`apply-finish`
    agent-doc verb rename (pi's Stage2 genuinely calls `ingest-apply`, per
    `index.ts`'s `wiki_write` tool — CC's rename does not apply here), the P8
    marker-inject hook hardening (pi's marker handling is native TS, not a spawned
    python hook), and the exec-bridge exit-code map (already generic over the exit
    code, not per-verb — the new rc2/64 conditions are handled without a TS change).
  - Redaction pattern change (drive-letter/tilde masking) changes some existing
    pages' content-hash on first re-ingest after this sync (one-time dedup-hash
    migration note, upstream P11).
- Prior provenance commit: `53292e1` (ingest token/turn efficiency E1-E4 + stage1-blob-path
  and derived-tier code fixes, on top of the prior recorded commit `ee3b8e3`: adds
  `apply_finish.py` compound `apply-finish` verb (E3) with F1/F2 checks, `begin`
  output drops the inline `redacted_body` field in favor of a code-authored
  `raw_rel_path` + `declaration_hash` + `stage1_blob_path` contract (E1/E2 +
  follow-up #1), a plan-fanout derived-tier guard (#2 follow-up, fail-closed before
  persisting `planned_clusters`), an ingest execution-discipline guard added to both
  SKILL.md docs (no delegate/script/parse-stdout; recover via `ingest abort` only),
  a Stage1 JSON blob (`touched`+`edits`) contract so plan-fanout parses it (§6,
  aligning both SKILLs + the apply worker), and a follow-up fix to the Stage1
  extract agent def's stale input contract (`raw_rel_path` path-read, not inline
  body). Copy-rule dirs verified bit-for-bit against this commit (git-blob
  extraction via `git show <hash>:<path>` per file, plus independent `git
  hash-object` blob-SHA comparison — 90/90 files match, 0 mismatches). NOTE: the
  copy-rule (Python) carries the full E3 apply_finish driver, but pi's prompt/TS
  layer does NOT port E3 (design doc: E3's compound `apply-finish` verb is
  incompatible with pi's `wiki_write`-tool-mediated Stage2, where the orchestrator
  never holds a manifest to compound — pi remains on the granular `ingest-apply`
  verb; the F2 page-set check E3 carried is an accepted residual risk, see
  `llm-wiki-ingest-efficiency-port-design.md`). pi's applicable subset (E1/E2+#1,
  §6, #2 tier guard, E4, D4 doc-drift fix) is ported in later phases of this port
  (see the port task/design doc), not in this re-copy.
- Copy date: 2026-07-13
- **Partial apply: `b6e7fc5`** ("feat(cc-config-dir): support CLAUDE_CONFIG_DIR in
  session-log readers", 2026-07-29) — ported the `CLAUDE_CONFIG_DIR`-aware union
  resolution for the CC session-log ingest path (WP-B', `_projects/pi-extensions-dev/`
  spec `agent-dir-env-support-design.md`). New file `llmwiki/ingest/cc_paths.py` and
  `tests/test_cc_paths.py` are bit-for-bit; `llmwiki/ingest/cc_log_project.py`,
  `llmwiki/ingest/ingest_driver.py`, `tests/test_session_plan.py` carry the wiring
  hunks plus comment-only adaptations (see "Adapted paths" below). `cc_views.sql`'s
  contract comment was added but its executable content (the anchor glob) is
  unchanged. That copy was pinned to `b6e7fc5` specifically — see
  `scripts/check_copy_rule.py`'s `_SYNC_REF` — not whatever is on
  upstream `main` at any given time; bump both together on the next deliberate re-copy.
  (The pin has since moved to `1057062` — see the pin-bump entries below.)
- **b3-followup port (2026-07-30, still at `b6e7fc5`)** — a copy-rule audit (WP-B″)
  found 5 CC-side test files with no pi counterpart; classification (grepping pi's
  suite for each CC test's target symbols/behavior) showed 4 were genuinely
  unported. Added verbatim, bit-for-bit: `tests/test_ingest_driver_exit_codes.py`,
  `tests/test_ingest_shim_hint.py`, `tests/test_ledger.py`. The 5th
  (`tests/test_view_exit_codes.py`) was a partial overlap — 4 of its 5 scenarios
  merged into `test_generate_wiki_view.py` (now tier C, see below); the 5th
  scenario already existed there as `test_marker_absent_errors`.
- **Pin bump: `b6e7fc5` → `fa698e5`** (2026-08-08) — `fa698e5` was CC `main`'s HEAD at the
  time. The interval `b6e7fc5..fa698e5` touches `plugins/llm-wiki` in **five** commits, not
  the two that the shared-core sync produced: `0a0e33a` and `fa698e5` absorbed pi's own
  changes INTO CC, while `ef2add2`, `0df3e61` and `c28d63d` originated in CC and had never
  reached pi. So the bump both cleared old drift and imported new drift. Measured before and
  after (`LLMWIKI_CC_UPSTREAM_DIR` opt-in mode): 10 failed → 7 failed, of which 6 cleared,
  4 persisted and 3 were newly exposed. Two of those were real pi defects, ported here rather
  than papered over with a manifest entry:
  - `llmwiki/ingest/cc_paths.py` + `tests/test_cc_paths.py` — CC's `ef2add2` fix. The
    `$CLAUDE_CONFIG_DIR` union dedup compared roots for equality only, so a root nested under
    another was globbed twice and **doubled every row it contributed**. Ported `_norm_parts`,
    `_covers` and the containment-based `add()` (keep maximal roots only).
  - `llmwiki/ingest/cc_log_project.py` + `tests/test_cc_log_project.py` — CC's `0df3e61`
    role-less `_meta` variant. `_RE_MODE_BLOCK` only matched the role-ful header
    (`Two response axes:`), so the role-less mode block survived boilerplate stripping and
    broke dedup. Ported the `_MODE_HEADER_LINES` alternation. This was pi-internal drift, not
    just CC drift: `packages/role-mode/src/default-modes.yaml` is already marked
    `# source: ai-agent-toolkit@0df3e61` and emits that exact header.

  The remaining three (`llmwiki/cli.py`, `llmwiki/core/wiki_root_resolver.py`,
  `tests/test_cli_exit_codes.py`) are comment-only and moved to tier B — see that table below.
  `cc_views.sql` needed no action: the bump alone cleared it.
- **Pin bump: `fa698e5` → `5e56afd`** (2026-08-11) — a narrow, single-commit bump: the interval
  `fa698e5..5e56afd` touches `plugins/llm-wiki` in exactly **one** commit (`5e56afd`,
  "fix(llm-wiki): stop mode-block strip from mis-stripping active lines"), and only in the two
  files re-copied here, so unlike the previous bump this one imports no unrelated drift. Ported:
  - `llmwiki/ingest/cc_log_project.py` — `_MODE_TRAILER_KEYWORDS` carried `"Role:"` / `"Mode:"`,
    but the active declaration line CC's role-mode hook injects is always the lowercase literal
    `role: <value>` / `mode: <name>` (`plugins/role-mode/hooks/mode_inject.py` builds its
    `active_lines` from `f'role: {...}'` / `f'mode: {...}'` — never user-controlled case), so
    `_RE_MODE_BLOCK` terminated at that line and left the active line, the whole mode body and
    `_common.md` unstripped in **every** mode-carrying ingested turn — not just ones using the
    newer `mode:<name>/<seg>` suffix. The keywords are now `"role: "` / `"mode: "`: lowercase
    **and** with a trailing space. The space is load-bearing, not cosmetic — `additionalContext`
    is prepended to the user's turn, so the injected block and the user's typed prompt are
    adjacent with no terminator between them, and only the space separates the injected
    `mode: survey` from a user's own `mode:survey` invocation slug (role-mode's `MODE_RE` accepts
    no spaced form, so a spaced one is not a slug at all). A space-less keyword merely trades
    under-stripping for over-stripping and eats the user's first line.
  - `tests/test_cc_log_project.py` — CC's 6 new regression tests, bit-for-bit. One of them,
    `test_boilerplate_does_not_eat_user_bullet_lines_is_known_gap`, pins an **accepted residual**
    rather than desired behavior: consumption still has no explicit end-of-injection terminator,
    so a user prompt whose leading lines are bullets is absorbed by the `-` alternative (a
    different branch, untouched by the colon+space fix). It is a tripwire — a future terminator
    change must fail it loudly and get re-judged, not pass silently.

  Comment-only drift on `cc_log_project.py` was cleared in the same pass: the 2026-07-30
  role-less-split explanation had never been re-copied, so pi's comments described a
  single-header-form world while its code already carried the `_MODE_HEADER_LINES` alternation.
  Pi's one tier-B adaptation on that file (the spec-doc pointer) was re-applied after the copy.
  Measured: copy-rule enforcement 94 passed / 1 skipped both before and after the bump; package
  suite 511 → 517 passed in default mode (+6, exactly the new tests) and 611 passed / 3 skipped
  in `LLMWIKI_CC_UPSTREAM_DIR` opt-in mode.
- **Pin bump: `5e56afd` → `7457805`** (2026-08-12) — the `/wiki-file` + `/wiki-ingest-docs` rename
  change. The interval `5e56afd..7457805` touches `plugins/llm-wiki` in exactly **two** commits:
  `7457805` (the feature) and `295ff5e` (a standalone `.claude-plugin/plugin.json` version bump
  `0.1.3` → `0.1.4`, one file, outside the copy-rule dirs — pi's `package.json` version is tracked
  independently and was deliberately NOT bumped with it). Re-copied bit-for-bit:
  `llmwiki/ingest/pi_log_project.py`, `tests/test_cc_log_project.py`,
  `tests/test_cc_log_project_batch.py`, `tests/test_path_b_loop_parity.py`, `pyproject.toml`,
  `uv.lock`. The two tier-B files (`llmwiki/ingest/ingest_driver.py`,
  `llmwiki/ingest/cc_log_project.py`) were copied whole and pi's spec-doc-pointer adaptations
  re-applied afterwards — upstream did not touch either adapted comment region.
  - `pyproject.toml` / `uv.lock` gained a **`duckdb>=1.5.5` dev-group dependency**. Taken rather
    than skipped: pi's projector for pi logs is a filesystem walk, but pi also vendors
    `llmwiki/ingest/cc_log_project.py` and its two tier-A tests
    (`tests/test_cc_log_project.py`, `tests/test_cc_log_project_batch.py`), which exercise the
    DuckDB scan. The dep was previously satisfied ad hoc in the local `.venv` and undeclared.
  - `tests/test_ingest_driver.py` is tier C, so CC's new cases were **ported individually** on top
    of pi's own: the D13 `--cutoff` block (role-only anchor, incl. the D7-strip composition test),
    the D14 `--turns` hash-verification block (fail-closed, drop-only), the W2 per-run
    `llmwiki-stage1-*` dir cases (per-run uniqueness, no dir on a dedup no-op, no extra dir under
    `--out_dir`, manifests inheriting the dir), the two prune/cleanup guards for the new prefix,
    and the `tool_uses` key drop in `test_begin_ledger_diff_runs_inside_lock` (the projection no
    longer carries tool traffic).
  - New CC-only file `tests/test_skill_command_surface.py` was triaged as an **outright
    exclusion** — it walks CC's `skills/<dir>/SKILL.md` layout, which pi does not have. See the
    exclusion table below.
  Measured: copy-rule enforcement 94 passed / 1 skipped after the bump; package suite
  517 → 558 passed / 7 skipped in default mode.
- **Pin bump: `7457805` → `e6be64b`** (2026-08-12) — D7-pi, authored upstream-first for this
  side's benefit: the change is entirely in `llmwiki/ingest/pi_log_project.py`, a module CC
  itself never reaches (it runs only under `--kind=fe_pi_log`, which no CC command passes).
  Fixed on the canonical anyway rather than on the mirror, per the copy rule. Re-copied
  bit-for-bit: `llmwiki/ingest/pi_log_project.py` and `tests/test_pi_log_project_batch.py`
  (+7 cases). See the `/wiki-file` section below for what the filter does and why blanking
  beats dropping. Measured: copy-rule enforcement 94 passed / 1 skipped; package suite
  558 → 565 passed / 7 skipped in default mode.
- **Pin bump: `e6be64b` → `f48ed74`** (2026-08-19) — the D12 `source_ref` ledger change, routed
  here by a sibling handoff. The interval `e6be64b..f48ed74` touches `plugins/llm-wiki` in five
  commits, **four** of which reach the copy-rule dirs — and all four were pulled, because pinning
  to `f48ed74` requires the whole run, not just its tip:
  - `1bf988e` — fail closed when a cc sid has no session log.
  - `16c2692` — record the empty-projection no-op as accepted behavior (driver docstring only).
  - `ca18010` — pin UTF-8 at the remaining subprocess text-mode sites.
  - `f48ed74` — store `source_ref` in a wiki-root `.llmwiki.source-ref.jsonl` ledger, plus the
    two pre-lock `--external` guards.

  (The fifth, `60c6085`, touches `USER_GUIDE(_ja).md` only — outside the copy-rule dirs.)
  Re-copied bit-for-bit (tier A, 9 files, two of them **NEW** on this side):
  `llmwiki/ingest/source_ref_log.py` (NEW), `tests/test_source_ref_log.py` (NEW, 23 cases),
  `llmwiki/ingest/frontends.py`, `templates/SCHEMA.md`, `templates/wiki/README.md`,
  `tests/test_cc_log_project.py`, `tests/test_cc_log_project_batch.py`,
  `tests/test_read_profile_closure.py`, `tests/test_wiki_init.py`. Tier B (upstream range diff
  applied, pi's comment/docstring adaptations re-applied afterwards): `llmwiki/cli.py`,
  `llmwiki/ingest/ingest_driver.py`, `llmwiki/ingest/cc_log_project.py`,
  `tests/test_cc_paths.py`. The manifest in `scripts/check_copy_rule.py` needed no
  entry change, so the tables below needed none either.
  - `tests/test_ingest_driver.py` is tier C, so `1bf988e`'s two scenarios were **ported**
    individually on top of pi's own cases — Path A fails closed when the cc sid has no session
    log, and the Path B `--turns` channel stays unaffected because its sids came from the
    corpus. `mkdir(exist_ok=True)` is the only fixture adaptation.
  - Prompt layer: `src/prompts/wiki-ingest-sessions.md` lost its `external=` axis and its
    `--external="<external>"` forwarding. That command pins `--kind=fe_pi_log`, and the new
    guard refuses a locator on a projection origin with a hard `EX_USAGE=64`, so every run that
    forwarded one would now fail outright. `/wiki-ingest-docs` keeps `external=`: it never
    passes `--kind` (D11) and so resolves FE-B, where the locator is valid.

  Measured: copy-rule enforcement 96 passed / 1 skipped; package suite 659 → 692 passed /
  3 skipped in `LLMWIKI_CC_UPSTREAM_DIR` opt-in mode with no module uncollected; `npm test`
  40 passed / 40.

- **Pin bump: `f48ed74` → `4a7f3dd`** (2026-08-19) — pj scope fails closed when a `--sid` WAS
  given but that session's own state file is unusable, routed here by a sibling handoff. The
  interval `f48ed74..4a7f3dd` touches `plugins/llm-wiki` in exactly one commit, so the pin moves
  by that commit alone. Upstream defect: `_latest_state_project` read
  `_projects/_state/<session_id>.json` first but on absent / unreadable / empty-`project` fell
  THROUGH to the mtime-latest scan of `_projects/_state/*.json` — silently resolving whichever
  session wrote last, i.e. a **different concurrent session's** project, as a normal rc=0
  `scope="pj"`. It now returns `None` inside the `if session_id:` branch; the mtime-latest scan
  stays reachable only for a falsy `session_id`, so no-`--sid` callers are unchanged.
  - Re-copied bit-for-bit (tier A, 3 files): `tests/test_wiki_root_resolver.py`,
    `pyproject.toml` (declares `markdown`/`nh3` in the `dev` group — the suite imports the view
    module directly and so never passes through the entrypoint carrying their PEP 723
    declaration, the same reason `duckdb` is already there), `uv.lock`.
  - Tier B (upstream commit diff applied, pi's comment-only adaptations preserved — the hunks
    do not overlap them): `llmwiki/core/wiki_root_resolver.py`, `llmwiki/cli.py`,
    `tests/test_cli_exit_codes.py`, `tests/test_session_plan.py`. The manifest in
    `scripts/check_copy_rule.py` needed no entry change, so the tables below needed
    none either.
  - Observability: the gated `explain` keyword ports as-is. It is `False` by default and set
    only by the `resolve-root` verb, which prints one `pj-skip: ...` line on **stderr**. stdout
    (root, then scope) and the 0 / 2 (`NO-WIKI`) exit codes are untouched — readers must keep
    branching on the exit status, never on stderr text.
  - **The TS adapter needed no change** (P-parity row of the handoff, non-applicable): it never
    reads a state file itself. `src/exec-bridge.ts`'s `resolveRoot()` and the
    `before_agent_start` handler in `src/index.ts` both shell out to `resolve-root --sid <sid>`,
    so the fail-closed posture arrives through the vendored Python. `src/prompts/*.md` and
    `src/skills/wiki-query/SKILL.md` state only that a bash `resolve-root` **without** `--sid`
    falls back to mtime-latest, which is still true, so no prompt/skill text changed either.
  - pi-side exposure is the same failure mode as CC's, not a milder one: taskflow's own writer
    defaults `project` to the empty string (`packages/taskflow/src/state.ts`, `DEFAULTS`) for a
    session that never received a project assignment, and `cleanupStaleMarkers` keeps such
    markers for 7 days. An empty string is treated as no project on both sides. A read-only
    census of this workspace's `_projects/_state/` on 2026-08-19 put 3 of 870 uuid-stem files in
    the fallback condition (0 with the key missing, 0 unreadable).

  Measured: copy-rule enforcement 96 passed / 1 skipped; package suite 596 → 604 passed /
  7 skipped in default mode and 692 → 700 passed / 3 skipped in `LLMWIKI_CC_UPSTREAM_DIR`
  opt-in mode; `npm test` 40 passed / 40. Control arm: the 10 new/inverted cases were run
  against the pre-change tree (post-change tests on pre-change source) and **5 fail there** —
  the 4 resolver cases and the CLI `pj-skip` case; the other 5 (the two `session_plan` contrast
  cases, the happy path, the no-`--sid` explain-absent case, and the empty-`session_id`
  mtime-latest case) pass on both sides by design.

- **Pin bump: `d809157` → `78f1ab6`** (2026-09-17) — the qmd read-path change, routed here by
  a sibling handoff. The interval `d809157..78f1ab6` touches `plugins/llm-wiki` in three
  commits — `91bda1f` (typed query document, `--no-rerank`, `_launcher`, `_QUERY_TIMEOUT`
  300 → 30), `73769b0` (the `qmd embed` exit status is checked instead of dropped) and the
  `Release llm-wiki 0.1.5` commit — and the copy-rule dirs drift in exactly two files, so the
  pin moves by those alone.
  - Re-copied bit-for-bit (tier A, 2 files): `llmwiki/read/qmd_search.py`,
    `tests/test_qmd_search.py`.
  - No tier-B file falls in the interval, so no comment-only adaptation had to be re-applied
    and the manifest in `scripts/check_copy_rule.py` needed no entry change — the tables below
    needed none either.
  - Why this arrived as one bump and not two: the handoff was written while the two fixes sat
    on different unmerged CC branches, a state no single `_SYNC_REF` can represent, since
    tier A is bit-for-bit against one commit. The copy was deferred on that basis and
    unblocked the same day when CC merged the branches; `78f1ab6` carries both. The union
    resolves the one textual overlap — both commits edit `ensure_collection`'s docstring — by
    keeping the embed-exception paragraph and the no-ceiling paragraph and dropping the
    sentence `Only an UNRUNNABLE binary is fatal.`
  - `_launcher` is load-bearing on this platform, not a no-op: `shutil.which("qmd")` here
    returns `…\npm\qmd.CMD`, and cmd.exe truncates a command line at the first newline inside
    an argument — silently, exit 0. A typed query document is multi-line, so through the shim
    only its first line arrives and every flag after it is discarded. Unwrapping the shim to
    its JS entry and running that under node is also what this repo's own rules require of any
    `.cmd` launcher.
  - **The TS adapter needed no change** (P-parity row of the handoff, non-applicable):
    `grep -rn "qmd|rerank" src/` returns no hit in any `.ts` file, and no hook, verb, exit code
    or CLI surface moved. The two behaviour statements that do mention qmd
    (`src/skills/wiki-query/SKILL.md`, `src/prompts/wiki-reindex.md`) were corrected separately
    in `130cf97`, before this copy landed; they describe the unbounded first query, and
    deliberately not the 30s query ceiling, which did not exist here until this bump.
  - Chain gap, pre-existing and recorded rather than back-filled: the previous entry ends at
    `4a7f3dd`, but the script was pinned at `d809157` with no entry for that bump, and
    `4a7f3dd` no longer exists upstream (`git cat-file -t 4a7f3dd` → "Not a valid object
    name"), so the `4a7f3dd..d809157` interval cannot be reconstructed from here. The same
    rewrite dropped `4b9c6ff`, the hash the handoff names for the embed fix; its content
    re-landed as `73769b0`.

  Measured: `npm run check:copy-rule` against `78f1ab6` → 96 pi-side files, 92 compared,
  4 excluded (tier C), 7 adapted (tier B), exit 0. Package suite 604 → 615 passed / 2 skipped,
  identical in default and `LLMWIKI_CC_UPSTREAM_DIR` opt-in mode — this package carries no
  copy-rule pytest module, so the lint is the npm script alone and the two modes no longer
  differ. Control arm: the 11 new cases were run against the pre-change source (post-change
  tests on pre-change `qmd_search.py`) and **9 fail there** — the four `_query_doc` cases, the
  typed-argv case, the three `_launcher` cases and the `embed` exit-code case. The other 2
  (`test_ensure_collection_passes_no_timeout`,
  `test_ensure_collection_tolerates_nonzero_collection_add`) pass on both sides by design: the
  old code already passed no timeout and already tolerated a non-zero `collection add`.
  `npm test` ended 40 passed / 40, but not on every run: `src/agent-install-wiring.test.ts`
  "falls back to getAgentDir() (PI_CODING_AGENT_DIR) when no agentDir is injected" timed out at
  5003ms on the first two runs of this session and passed on the next four (one full suite, three
  targeted). It is a flaky timeout, not a regression — one of the two failing runs was the
  stashed-baseline arm, so it fails with this work absent — and four clean runs do not show it
  closed. Left alone; not this bump.

- **Pin bump: `78f1ab6` → `b058f3d`** (2026-09-28) — state-file scan filtered to session
  files only, `session-plan`'s argv parsing made strict, per-test temp-dir isolation added,
  and `/wiki-view` gained `--sid`, routed here by a sibling handoff. The interval
  `78f1ab6..b058f3d` touches `plugins/llm-wiki` in five commits — `33ab9a3` (session-plan
  flags to `=` form, already applied to Pi in `f242edf`), `0396aaa` (the 36-character-stem
  session-state-file filter on three `_projects/_state/` scans, plus `_check_session_plan_argv`
  rejecting unknown flags / space-separated values / stray positionals with `EX_USAGE=64`),
  `c5466b9` (test rename only), `3581692` (an autouse per-test temp-dir fixture, so the suite
  stops littering the real system temp), and `b058f3d` (`llmwiki/view/generate_wiki_view.py`
  gains `--sid`, so pj resolves this session's own wiki instead of the mtime-latest one) —
  `52b8856` touches only `skills/wiki-reindex/SKILL.md`, outside the copy-rule dirs, so the pin
  does not move for it.
  - Re-copied bit-for-bit (tier A, 5 files): `llmwiki/view/generate_wiki_view.py`,
    `tests/conftest.py`, `tests/test_ingest_driver_exit_codes.py`,
    `tests/test_path_b_loop_parity.py`, `tests/test_wiki_root_resolver.py`.
  - Tier B (CC's diff applied, Pi's own comment-only adaptations preserved):
    `llmwiki/core/wiki_root_resolver.py` (kept Pi's drop of the "pi-side" qualifier in the
    child-scope docstring — the referenced E2E lives in a different repo),
    `llmwiki/ingest/ingest_driver.py` (kept Pi's own 2-point "SYNC CONTRACT" comment block, not
    CC's 4-point version — Pi has no `inspect-cc-log`/`revert` skills for CC's points 3–4, and
    points at Pi's own design doc), `tests/test_cli_exit_codes.py` and `tests/test_session_plan.py`
    (both were already byte-identical to the old pin, so this bump is a straight overwrite for
    the two).
  - Tier C (`tests/test_generate_wiki_view.py`): hand-ported CC's new
    `test_sid_selects_session_wiki` with the same assertions, not copied bit-for-bit — this
    file already carries pi-only merged scenarios (see the tier C table below).
  - `src/skills/wiki-init/SKILL.md` Step 1: replaced the stale "same lookup as `/progress`"
    wording with the 36-character-stem session-state-file description.
  - `src/skills/wiki-view/SKILL.md`: the launch line now threads `--sid "<session_id>"` (the
    bare `session_id` from `[wiki-active]`, the same convention every other Pi prompt already
    uses) right after `--serve`, keeping `llmwiki-view view --serve` contiguous for
    `/wiki-view-stop`'s `pkill -f` match; the resolver-explanation prose was updated to match.

  Measured: `check_copy_rule.py` against `b058f3d` → 96 pi-side files, 92 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0. Package suite 629 → 630 passed / 2 skipped in default
  mode. `npm test` (vitest) was flaky on the pre-existing, unrelated
  `src/agent-install-wiring.test.ts` 5000ms timeout (2 of 3 runs), passing 42/42 on the 3rd —
  same pattern recorded in the prior bump's entry, not a regression from this change.
  `check-exemption-charset.ts --strict`: rc 0, the wiki-view launch line's added `--sid` stays
  correctly declared-non-exempt (0 UNDECLARED).

- **Pin bump: `b058f3d` → `2ba6d5b`** (2026-11-12) — `enumerate` resolves globs from the CWD,
  the write commands share one transaction-residue rule, and `activation_scope` /
  `read_grounding` are marked INERT, routed here by a sibling handoff. In the copy-rule dirs
  the interval `b058f3d..2ba6d5b` holds that one commit only.
  - Re-copied bit-for-bit (tier A, 6 files): `llmwiki/core/config_resolver.py`,
    `llmwiki/core/wiki_toggle.py`, `templates/SCHEMA.md`, `tests/test_enumerate.py`,
    `tests/test_ingest_driver_exit_codes.py`, `tests/test_source_ref_log.py` (all six were
    byte-identical to `2ce3625`, the parent of `2ba6d5b`, before the copy).
  - Tier B (`llmwiki/ingest/ingest_driver.py`): CC's diff applied by a three-way merge
    (`git merge-file`, base `2ce3625`) with no conflict; the result differs from `2ba6d5b`
    only in Pi's own "SYNC CONTRACT" comment block, as before.
  - Tier C (`tests/test_marker_hook.py`): CC's new
    `test_inert_config_keys_do_not_change_hook_output` is not ported. It drives
    `hooks/wiki_marker_inject.py`, which Pi does not have (Pi's marker handling is native TS in
    `src/index.ts`), so it would only skip. `src/` and this README carry no
    `activation_scope` / `read_grounding` reference to mark INERT.
  - CC-only `tests/test_skill_command_surface.py` gained the hand-over and residue-rule pins;
    Pi's equivalents are new cases in `src/command-surface.test.ts`.
  - `src/prompts/wiki-ingest-docs.md`: each `enumerate` `files` entry goes to `begin`
    unchanged (the F-6 prefix is gone — see the F-6 paragraph below; the prompt and the driver
    must change in one commit), `enumerate` and every `begin` run from one working directory
    with no `cd`, the output description gains `base` and the root-only exclusion rule, the
    batch-head confirmation shows `base` and `pattern`, and rc 2 also covers an unexpandable
    pattern. Broad patterns now reach further (from a repository root, `"**/*.md"` lists
    `.venv/`, `node_modules/`, `tmp/`); as on CC this is documented, not capped, and the
    batch-head confirmation shows `base` and the list. On Windows an absolute pattern must be
    written `C:/...`: measured, Git Bash leaves a `/c/...` argument that contains a glob
    metacharacter unconverted, and the driver then matches nothing (rc 2).
  - All three write commands (`wiki-ingest-docs`, `wiki-ingest-sessions`, `wiki-file`) end in
    the same section, "Transaction-residue rule — stop and report". On `.llmwiki.lock already
    held`, `stale-journal:`, `no .llmwiki.txn sidecar`, `REFUSED no-journal`,
    `lock ownership mismatch`, or residue left on disk, the orchestrator stops the whole run
    and reports; `abort` is named only there, as operator recovery. This replaces "Recover
    ONLY via the driver's `ingest abort` verb".
  - The same change fixes a defect in Pi's two sweep loops, reproduced on the CLI before the
    fix. Failure-continue said a `begin` error goes to `finish fail`. After a lock-held
    `begin`, the lock and the sidecar on disk both belong to the other ingest and their tokens
    match, so `finish fail` passes `finish`'s ownership check: the measured run returned
    `{"rolled_back": true}` and removed the other ingest's lock, sidecar, journal and raw
    artifact, and that ingest's own `finish` then failed with `no .llmwiki.txn sidecar`. A
    `begin` error now gets no `finish`, and neither does a residue signal. Steps 5/8 also stop
    listing a `dedup_noop` short-circuit among the `finish fail` cases; it contradicted Steps
    1/4 and, under the residue rule, would have stopped the run on `no .llmwiki.txn sidecar`.
  - Superseded in part by the `92acf95` → `c79bbb4` entry below: a `finish fail` or `abort` (open
    sidecar) with no token, or with another transaction's token, no longer rolls the other ingest
    back, so
    "their tokens match" is no longer the reason the prompts give. The orchestrator's ban on
    `abort` and `finish fail` on residue stays, and the prompts' operator recovery is now two
    `abort` calls (the first shows the facts and changes nothing, the second names `--txn`).

  Measured: `check_copy_rule.py` against `2ba6d5b` → 96 pi-side files, 92 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0. Package suite 630 → 640 passed / 2 skipped (the
  re-copied `tests/test_enumerate.py` collects 23 instead of 13). `npm test` 51 → 63 passed:
  the 12 new `src/command-surface.test.ts` cases were red before the prompt edits and green
  after; `check-exemption-charset.ts --strict` rc 0. Python 3.12.11 (CC's spec checked `..`
  inside a glob on 3.11.13 only; the driver's anchor split keeps `..` out of `pathlib`).

- **Pin bump: `7b9eeab` → `1057062`** (2027-01-01) — three CC commits (`ca709ca`, `e120c43`, `1057062`),
  routed here by a sibling handoff. In the copy-rule dirs:
  - Re-copied bit-for-bit (tier A, 4 files): `llmwiki/core/config_resolver.py` (comments and one docstring:
    `override_scope` is INERT), `templates/.gitignore` (adds `.llmwiki.toggle.d/` and `.llmwiki.offer.d/`),
    `templates/SCHEMA.md` (`override_scope` INERT; `write_mode=implicit` is announced by each run, not at session
    start; the list of confirmations that `write_mode` does not switch) and `tests/test_wiki_init.py` (one test
    comparing the shipped `.gitignore` with the state names in the code).
  - `tests/test_marker_hook.py` (tier C) is not changed: CC's change is the message of an assertion that pi's file
    does not carry. `tests/test_skill_command_surface.py` stays excluded; its new pin has a pi-native case in
    `src/command-surface.test.ts` (the `/wiki-file` override entry under "`/wiki-file` range" below).
  - `/wiki-init` copies the templates into new wikis only. An existing wiki keeps its own `SCHEMA.md` and
    `.gitignore`.

  Measured: `check_copy_rule.py` against `1057062` → 117 pi-side files, 113 compared, 4 excluded (tier C),
  7 adapted (tier B), exit 0 (same counts as at `7b9eeab`). Package suite (pytest, `uv run --frozen --group dev
  pytest -q tests`) 1558 → 1559 passed, 4 skipped, and the same 1559 in `LLMWIKI_CC_UPSTREAM_DIR` opt-in mode.
  Python 3.12.11.

- **Pin bump: `1d7e8f8` → `7b9eeab`** (2026-12-11) — CC removed every legacy-format read path, in two commits that
  reach the copy-rule dirs (`af871aa` "Drop legacy-format read paths", `7b9eeab` "Drop leftover compat shims";
  a third, `a945f3b`, is a version bump outside them). Requested by a sibling handoff (user decision 2026-12-10:
  keep no code that reads an old format or name). What changed for a caller of the CLI:
  - `ingest-apply <root> <origin> --txn=<token> <cluster_ordinal>`: the ordinal is now required; omitting it, or
    passing an empty or non-integer one, exits 64 before anything is marked or written. pi's `wiki_write` made
    `cluster_ordinal` optional until this entry, so it is required there now (below).
  - `finish --expected_pages` is rejected with exit 64 (lock, sidecar and journal untouched). `finish` always
    checks the cluster receipts that `plan-fanout` planned.
  - `plan-fanout`'s proposal must be a file holding a JSON object with `touched`. Inline JSON, a bare list and a
    missing path exit 64; the manifests always sit beside the proposal file (no system-temp fallback).
  - `begin --turns` requires the `{sid, origin, turns}` object `project-batch` writes. A file with no `origin`, or
    a bare list, exits 64. A bare-int lock file is read as an unreadable lock, so it counts as held.
  - `resolve-root`: a bare positional argument, or any argument other than `--root` / `--sid`, exits 64. Without
    `--sid` the pj scope is skipped, where it used to pick the newest `_projects/_state/*.json`; the order after
    that is unchanged (workspace, CWD `.llmwiki`, child). Exit codes 0 / 2 / 64 and the stdout form are unchanged.
  - Internal only: `transaction.rollback(wiki_root)` lost its unused `cp`; `render_page_html(root, rel_path)` lost
    its unused `pages`; `_checkpoint_from_sidecar` is gone. `DriverUsageError` / `DriverOpError` still subclass
    `DriverError`, because `apply_finish` and `main()` catch the base.
  - Tier B (three-way merge with `git merge-file`, base `1d7e8f8`, no conflicts, pi's comments kept):
    `llmwiki/cli.py`, `llmwiki/core/wiki_root_resolver.py`, `llmwiki/ingest/ingest_driver.py`.
  - Tier A, re-copied bit-for-bit (`git hash-object` equals CC's blob at `7b9eeab`, 18/18):
    `llmwiki/ingest/apply_finish.py`, `llmwiki/view/generate_wiki_view.py`, `llmwiki/write/transaction.py`, and
    `tests/` `test_apply_finish`, `test_begin_catalog`, `test_begin_refile`, `test_cli_exit_codes`,
    `test_index_catalog`, `test_ingest_apply_origin`, `test_ledger_lifecycle`, `test_page_frontmatter`,
    `test_path_b_loop_parity`, `test_source_ref_log`, `test_stdio_utf8`, `test_transaction`, `test_txn_ownership`,
    `test_wiki_root_resolver`, `txn_support`.
  - Tier C, merged by hand: `tests/test_generate_wiki_view.py` (three-way merge, no conflicts) and
    `tests/test_ingest_driver.py` (7 conflicts). Five took CC's side (the `stage1_file` calls, the refusal tests for
    inline JSON, a bare list, a missing `origin` and `--expected_pages`, and CC's `test_plan_fanout_manifest_paths_file_under_out_dir_rides_cleanup`,
    which pi's file did not carry). Two took CC's call and kept pi's assertion message.
  - pi-side follow-up in `src/`: `wiki_write` declares `cluster_ordinal` as required and always passes it;
    `exec-bridge.ts`, the `wiki-file` / `wiki-ingest-docs` / `wiki-ingest-sessions` prompts, `wiki-query` and
    `wiki-init` skills and the `wiki-ingest-apply` agent no longer describe an optional ordinal, a
    direct/legacy `--expected_pages`, or an mtime-latest resolution. `wiki-init` now says to read this session's own
    state file (the id is the `session_id:` line of `[wiki-active]` or a `[Progress Session]` header). The
    `resolve-root` calls in `wiki-lint`, `wiki-promote` and `wiki-reindex` carry `--root` and are unchanged.

  Measured: `check_copy_rule.py` against `7b9eeab` → 117 pi-side files, 113 compared, 4 excluded (tier C),
  7 adapted (tier B), exit 0 (same counts as at `1d7e8f8`). Package suite (pytest, `uv run --frozen pytest tests -q`)
  1558 passed, 4 skipped, in default mode and in `LLMWIKI_CC_UPSTREAM_DIR` opt-in mode; the entry above recorded
  1553 passed, 4 skipped at `1d7e8f8` (that baseline was not re-run here). `npm test` in this package (vitest)
  194 passed. Python 3.12.11. Not observed: a pi session running `wiki_write` through the new schema end to end.

- **Pin bump: `28bcd42` → `1d7e8f8`** (2026-12-05) — one CC commit, "Reject unplanned pages in ingest-apply",
  routed here by a sibling handoff. Before it, the granular `ingest-apply` (the verb pi's `wiki_write` calls)
  wrote any page that passed the write gate, so a manifest holding a `rel_path` outside its planned cluster was
  committed and the extra page stayed in the wiki; only the compound `apply-finish` rejected one. Now, when
  the call carries a cluster ordinal, the sidecar holds `planned_clusters` (set by `plan-fanout`) and the ordinal
  is in range, a `rel_path` (separators normalized to `/`) outside `planned_clusters[<ordinal>]` raises
  `WriteRejected` with gate `cluster_pageset` and reason `rel_path(s) not in planned cluster <N>: [...]`. The
  check runs after the manifest is prepared and before the `WriteSession`, so nothing is written and no receipt
  is recorded. The CLI prints `REJECTED cluster_pageset <reason>` on stdout and exits 1; the transaction stays
  open and the orchestrator must call `finish fail` (the same contract as the existing granular rejections
  `page_frontmatter` and `transaction_metadata`). Not compared: a call without a cluster ordinal, a transaction
  without `planned_clusters`, and an ordinal outside the planned range. The omission side (a planned page
  missing) is still `finish`'s check, from `28bcd42`. This supersedes the `28bcd42` entry's "still does not
  reject" sentence. pi's `wiki_write` passes the worker's cluster ordinal on all three ingest prompts
  (`/wiki-ingest-docs`, `/wiki-ingest-sessions`, `/wiki-file`), so the check applies to every pi ingest path
  (source reading; not run through pi).
  - Tier B: `llmwiki/cli.py` — CC's diff `28bcd42..1d7e8f8` by a three-way merge (`git merge-file`, base
    `28bcd42`), no conflicts, exactly the 13 added lines; pi's comments kept.
  - Re-copied bit-for-bit (tier A): `templates/wiki/README.md` and `tests/test_page_frontmatter.py`
    (`git hash-object` equals CC's blob at `1d7e8f8`, 2/2). The new cases are
    `test_granular_rejects_a_page_outside_its_planned_cluster_without_write_or_receipt` and
    `test_granular_without_an_ordinal_is_not_compared_with_the_plan`.
  - Not copied: `tests/test_skill_command_surface.py` (already in `_KNOWN_CC_ONLY`). CC's `USER_GUIDE*.md`,
    `docs/` and `skills/wiki-lint/SKILL.md` changes are outside the copy-rule dirs.
  - No `src/` change, so `dist/` is unchanged. `src/agents/wiki-ingest-apply.md` still says an invented page
    makes "`finish` then reject the run"; that is now incomplete (the rejection comes at `wiki_write`) and was
    left as is, because the three orchestrators' "any other unresolved gate signal → `finish fail`" covers it.
  - Not changed, found while reading: `src/exec-bridge.ts` rejects an exit code other than 0 or 2 with the
    stderr tail only, and `REJECTED <gate> <reason>` is printed on stdout, so the worker's error carries no
    `REJECTED cluster_pageset` line (the `wiki_write` description says the gate error is "surfaced verbatim").
    Source reading; not run, so what stderr holds for this rejection is unverified.

  Measured: `check_copy_rule.py` against `1d7e8f8` → 117 pi-side files, 113 compared, 4 excluded (tier C),
  7 adapted (tier B), exit 0 (same counts as at `28bcd42`). Package suite (pytest) 1551 passed, 4 skipped →
  1553 passed, 4 skipped (`uv run --frozen pytest tests -q`; the baseline was re-run on the same tree with the
  change stashed). Python 3.12.11. Not observed: how often a worker sends a page outside its cluster.

- **Pin bump: `c79bbb4` → `28bcd42`** (2026-12-04) — two CC commits reach the copy-rule dirs (a third,
  `0aad05a`, is docs outside them), taken together because the pin is one commit, not a mix:
  - `0246081` "Issue the lint temp path in code" — `floor-check` gains two argument forms, routed here by
    a sibling handoff. `--new-candidates-file` creates `<system temp>/llmwiki-floor-<random>/`, prints the
    resolved `<that dir>/candidates.json` (the file is not created) and first removes `llmwiki-floor-*`
    directories in the system temp older than 24 h (best effort). `--candidates-file <path>` /
    `--candidates-file=<path>` accepts only a path of exactly that shape (checked after resolution,
    including that the grandparent is the system temp); any other path exits 64 before any read or delete.
    It reads the file, then removes the issued directory whether or not the read worked; an unreadable
    file prints `NO-CANDIDATES-FILE <reason>` and exits 2. Malformed JSON exits 64 and now names its source
    (`malformed stdin JSON` / `malformed candidates JSON`). The bare STDIN form is unchanged, but any other
    argument, including a bare `--candidates-file`, now prints usage and exits 64 (it used to be ignored and
    STDIN read). **pi does not use the new forms:** `src/prompts/wiki-lint.md` Step 3 still pipes the array
    into the bare verb, so pi's model composes no temp path, and its `not-exempt` declaration (STDIN, so the
    pipe stays) is still true. The issued-path form would add a write outside the wiki root to a command whose
    point is to be read-only, and `src/agents/wiki-lint.md` is pinned to the `read` tool.
  - `28bcd42` "Reject omitted planned pages" — a Stage2 manifest used to have to be a subset of its planned
    cluster, so a run that left a planned page out still committed. `apply-finish` now rolls back on
    `cluster_pageset` when a planned `rel_path` is missing, and the granular `finish` (the path pi's
    `wiki_write` → `ingest-apply` → `finish` takes) rolls back with `ingest-apply omits planned rel_path(s)
    (none written for them)` when a planned `rel_path` is absent from the sidecar's `applied_written`. This
    rides along with the commit above and was **not** routed here as its own handoff. **Prompt wording was not
    brought along with the pin; a follow-up did (2026-12-04, `src/` only):** `src/agents/wiki-ingest-apply.md`
    and the `wiki_write` `pages` description in `src/index.ts` now say the manifest holds one entry for every
    `rel_path` of the worker's cluster that has an `edits` entry and no other, and that leaving one out rolls
    the run back with nothing written (they used to say "one entry per proposed page"). The three ingest
    prompts (`wiki-file`, `wiki-ingest-docs`, `wiki-ingest-sessions`) say `finish` checks the C2 receipts and
    that every planned page was written, and say what a rejected `finish success` means: exit 3, `omits planned
    rel_path(s)`, already rolled back, do not call `finish` again, do not write the page by hand, not
    transaction residue. Before it the three prompts said `finish` proves completeness "from the C2
    receipts"; `wiki-file` also had no instruction for a `finish` that exits non-zero. The two checks do not
    cover an extra page (a `rel_path` the plan lacks): at this pin the granular `ingest-apply` + `finish` path
    still does not reject one, and no prompt says it does. Superseded by the `28bcd42` → `1d7e8f8` entry
    above: the granular `ingest-apply` now rejects one when called with a cluster ordinal.
  - Re-copied bit-for-bit (tier A): `llmwiki/ingest/apply_finish.py`, `llmwiki/ingest/sweep.py`,
    `tests/test_apply_finish.py`, and the new `tests/test_floor_check_candidates_file.py` (stdlib, `pytest`
    and `llmwiki.cli` only; runs unchanged in this layout, 25 cases).
  - Tier B (2 source files): `llmwiki/cli.py`, `llmwiki/ingest/ingest_driver.py` — CC's diff
    `c79bbb4..28bcd42` by a three-way merge (`git merge-file`, base `c79bbb4`), no conflicts; pi's comments
    kept.
  - Tier C: `tests/test_ingest_driver.py` — the same three-way merge onto pi's own file. One conflict, on a
    line pi had written without CC's explanatory message (`assert sidecar["applied_written"] == []`); CC's
    form was taken. The two cases CC rewrote/added (`test_c2_empty_manifest_for_a_planned_page_rolls_back_finish`,
    `test_c2_partial_manifest_rolls_back_finish_and_the_full_set_commits`) came with it.
  - Not copied: `tests/test_skill_command_surface.py` (gains two pins on CC's `wiki-lint/SKILL.md` Steps 3–4),
    `tests/test_sweep_docs.py`, `tests/test_sweep_sessions.py` — all already in `_KNOWN_CC_ONLY`. The
    "38 failures" in the exclusions table was measured at an earlier pin; both sweep files gained cases here
    and it was not re-measured.
  - No `src/` change, so `dist/` is unchanged.

  Measured: `check_copy_rule.py` against `28bcd42` → 117 pi-side files, 113 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0 (was 116 / 112 / 4 / 7 at `c79bbb4`). Package suite (pytest)
  1522 passed, 4 skipped → 1551 passed, 4 skipped (`uv run --frozen pytest tests -q`). Python 3.12.11.
  Run through `bin/llmwiki` in this layout: `floor-check --new-candidates-file` printed a path under the
  system temp; writing a candidates array there and calling `--candidates-file` with it printed the
  `FLOOR-VIOLATION` line and removed the directory; a path outside the issued shape exited 64; the bare
  STDIN form still worked. Not observed: a model copying the printed path (pi does not ask it to), the 24 h
  prune on a real temp directory, Windows 8.3 short temp names.

- **Pin bump: `92acf95` → `c79bbb4`** (2026-12-04) — CC's W7-b change, "Tie ingest verbs to the txn
  owner". Before it, every ownership token was on disk twice (the lock file and the sidecar's
  `lock_token`), so any caller could behave as the owner: after a lock-held `begin`, the loser's
  `finish fail` or `abort` rolled the winner's transaction back (the `{"rolled_back": true}` run
  recorded under the residue rule above). Now `begin` prints a `txn` token (`null` for a
  `dedup_noop` / `auto_closed` run), and `plan-fanout`, `finish` (both outcomes), `apply-finish` and
  `ingest-apply` require it as `--txn=<token>`: missing or empty → exit 64, no sidecar → exit 2
  `no .llmwiki.txn sidecar`, another token → exit 2 `lock ownership mismatch`. `abort` with an open
  sidecar and no `--txn` changes nothing, exits 2 and prints the token, origin, source, start time
  and last stage time; `--txn=<token>` names the transaction and rolls it back. It also exits 2
  while a process that marks its work (`active-<pid>` in `.llmwiki.txn.d/`, kept by `plan-fanout`,
  `ingest-apply`, `apply-finish` and `finish`) is running on the transaction; `sweep-start` and
  `sweep-next` leave no mark, so the refusal does not cover a sweep in flight, and `abort` cannot
  tell a session waiting between verbs from an abandoned one. `--not-running=<pid>` removes one pid
  from that check. Residue with no sidecar (an interrupted `begin`) still needs no token. The
  token is not secret: a bare `abort` prints it and the lock file holds it, so the check guards
  against one ingest acting on another by mistake, not against a caller who means to. Routed
  here by a sibling handoff. The registered boundary contracts (exit-code map, `[llm-wiki:file]`,
  `INGEST_VERBS`) are unchanged by it; the `--txn` flag, `abort`'s `--not-running`, and the `txn`
  key of `begin`'s stdout are new argument forms.
  - Re-copied bit-for-bit (tier A): `llmwiki/ingest/apply_finish.py`, `llmwiki/ingest/sweep.py`
    (it now records `begin`'s `txn` in `open_txn.lock_token` and passes it to the verbs it composes),
    `llmwiki/write/transaction.py`, the two new files `tests/test_txn_ownership.py` and
    `tests/txn_support.py`, and 14 existing test files re-calling the verbs with a token.
  - Tier B (2 source files, 2 tests): `llmwiki/cli.py`, `llmwiki/ingest/ingest_driver.py`,
    `tests/test_cli_exit_codes.py`, `tests/test_session_plan.py` — CC's diff `92acf95..c79bbb4` by a
    three-way merge (`git merge-file`, base `92acf95`), no conflicts; pi's comments kept.
  - Tier C: `tests/test_ingest_driver.py` — CC's diff applied to pi's own file (the call forms of
    `finish`, `plan_fanout`, `abort`, and the sidecar key set); pi's own cases untouched.
  - Not copied: `tests/test_skill_command_surface.py` stays in `_KNOWN_CC_ONLY`; its pins are carried
    pi-natively (below).
  - TS side, in the same change, because a re-vendor alone stops every Stage2 write (`ingest-apply`
    without `--txn` exits 64 before any write):
    - `wiki_write` (`src/index.ts`) takes a required `txn` parameter (non-empty string) and runs
      `ingest-apply <root> <origin> --txn=<txn> [<cluster_ordinal>]`. The token reaches the tool only
      through that parameter, relayed from the orchestrator by the model; the tool does not read it
      from `.llmwiki.txn` or `.llmwiki.lock`, which would make every caller the owner again.
    - The three prompts capture `txn` from the `begin` output of that item (file, session, or run),
      pass it as `--txn="<txn>"` to `plan-fanout` and `finish` (both outcomes) and into every
      `wiki-ingest-apply` dispatch, and `src/agents/wiki-ingest-apply.md` lists it among the worker's
      inputs. Pi's orchestration does not call `apply-finish`, so no prompt carries it.
    - The text the new behavior makes false is replaced: "you thread no transaction state" now
      excepts the token, and the residue section's recovery is two `abort` calls instead of one
      (the reason "their tokens match and `finish fail` would roll that ingest back" is gone). The
      orchestrator still does not run `abort` or `finish fail` on residue; it stops and reports.
    - Command lines carry the token as `--txn="<txn>"`, double-quoted like the other placeholders: an
      unquoted `<txn>` parses as a redirect and drops the command out of the shellReview exemption.
      `scripts/check-exemption-charset.ts` gains the placeholders `<txn>` and `<token printed by the
      first call>` (kind `id`).
    - `src/command-surface.test.ts` pins the surface (token on every `plan-fanout` / `finish` line,
      capture from that item's `begin`, dispatch, worker inputs, two-step `abort`, old claims gone);
      the new `src/wiki-write-txn.test.ts` pins what `wiki_write` hands to `ingest-apply`.
  - pi-studio's `docs/manual/{en,ja}/troubleshooting.md` `## llm-wiki` and its `known-issues.md` are
    not changed by this repository; they belong to pi-studio's own handoff.

  Measured: `check_copy_rule.py` against `c79bbb4` → 116 pi-side files, 112 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0 (was 114 / 110 / 4 / 7 at `92acf95`). Package suite (pytest)
  1482 → 1522 passed, 4 skipped (`uv run --frozen pytest tests -q`). `npm test` 154 → 166 passed
  (7 new cases in `src/command-surface.test.ts`, 5 in `src/wiki-write-txn.test.ts`);
  `check-exemption-charset.ts --strict` rc 0, `biome check` rc 0. Python 3.12.11.
  One real-model run (not a rate): `/wiki-ingest-docs ./note.md write_mode=implicit` on a one-file
  isolated wiki, orchestrator `google/gemini-3.1-pro-preview`, pi CLI 1.7.0 (`dist/cli.js`, headless
  RPC), with `wiki-ingest-extract` / `wiki-ingest-apply` dispatched by the subagent package from the
  fixture's `packages`. The `txn` printed by `begin` is the value in `plan-fanout --txn`, in the
  `wiki-ingest-apply` dispatch text, in the worker's `wiki_write` call and in `finish --txn`
  (equality read from the session transcripts); `wiki_write` returned `written:`, which the verb
  returns only for a matching token, and `finish` returned `{"committed": true}` with no lock or
  sidecar left. The argv that `ingest-apply` itself received was not logged; it is shown by the
  unit case on `wiki_write`. The first `plan-fanout` of the run exited 64 because the model had
  not yet written the Stage1 blob (no token involved); it repeated the call with the same token.
  Not observed: `finish fail --txn`, a sweep over several items, the `abort` recovery, a second
  concurrent ingest.

- **Pin bump: `618350e` → `92acf95`** (2026-12-04) — CC's ingest sweep verbs. A sweep over many
  files or sessions used to be a loop the parent LLM ran itself, one verb call per item; CC moved
  the loop into two new driver verbs, `sweep-start` and `sweep-next`, which compose `begin`,
  `plan-fanout`, `apply-finish`, `finish`, `project-batch`, `session-plan` and `enumerate` in one
  process and return one action at a time, plus a CC PostToolUse hook that saves each Stage reply.
  Routed here by a sibling handoff. `INGEST_VERBS` is now 11 entries (the first 9 unchanged and in
  the same order); the exit-code map, the `[llm-wiki:file]` tag, the strip regexes and
  `cc_views.sql` are byte-unchanged.
  - Re-copied bit-for-bit (tier A, 5 files): `bin/llmwiki-ingest` (docstring), `llmwiki/ingest/cc_paths.py`
    (`session_project_dirs`, `apply_project_dirs_glob`, `read_cc_views_sql_for_dirs`),
    `tests/test_ingest_shim_hint.py` (verb count 9 → 11), and the new `llmwiki/ingest/sweep.py` and
    `tests/test_narrow_scan.py`.
  - Tier B (2 files): CC's diff `618350e..92acf95` applied by a three-way merge (`git merge-file`,
    base `618350e`), no conflicts; pi's comment-only adaptations kept. `ingest_driver.py` gains the two
    verbs and the `_narrow_scan` / `_dest_dir` parameters, `cc_log_project.py` gains
    `extract_turns_batch(narrow=)`; the code is token-for-token CC's.
  - Not copied (`_KNOWN_CC_ONLY`, 5 tests): `tests/test_sweep_capture_hook.py` (reads CC's
    `hooks/hooks.json` and `hooks/wiki_sweep_capture.py`), `tests/test_sweep_skill_text.py` (imports
    from the already-excluded `tests/test_skill_command_surface.py`), and `tests/test_sweep_docs.py`,
    `tests/test_sweep_sessions.py` with their helper `tests/sweep_support.py` (every sweep they play
    runs the CC hook as a subprocess). Measured 2026-12-04: copied as they are, 38 of the 80
    collected cases in the two sweep files failed here, and all 80 passed with the hook file placed
    beside them temporarily (then removed) — so the failures come from the missing hook, not from
    `sweep.py`. The vendored `sweep.py` is therefore executed by no pi test; only the narrowing
    it relies on (`tests/test_narrow_scan.py`) and the verb count are.
  - Not adopted on the TS side: pi's `/wiki-ingest-docs` and `/wiki-ingest-sessions` prompts keep
    looping the nine individual verbs, so `src/` is unchanged and `sweep-start` / `sweep-next` exist
    but no pi text calls them. Where pi's Stage2 differs: the prompts say the parent runs the loop and
    every verb ("NEVER script or batch the driver verbs"), Stage1 and Stage2 are the
    `wiki-ingest-extract` / `wiki-ingest-apply` subagents the parent dispatches, and Stage2 writes
    through `wiki_write`, which pipes the page manifest to `ingest-apply` on STDIN. `sweep-next`'s
    manifest handling is written for CC's file-based Stage2 and a hook-saved reply, neither of which
    pi has. The W7-b change (a `--txn` token that `begin` returns and the transaction verbs
    require), parked on the CC side at that point, was vendored next, in `c79bbb4` (entry above).
  - pi-studio's `docs/manual/{en,ja}/troubleshooting.md` `## llm-wiki` is not changed by this
    repository; it belongs to pi-studio's own handoff.

  Measured: `check_copy_rule.py` against `92acf95` → 114 pi-side files, 110 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0 (was 112 / 108 / 4 / 7 at `618350e`). Package suite (pytest)
  1468 → 1482 passed, 4 skipped (`uv run --frozen --group dev pytest -q tests`). `src/` is unchanged,
  so `dist/` and the vitest suite are not rebuilt. Python 3.12.11.

- **Pin bump: `6147672` → `618350e`** (2026-12-03) — one sentence in `templates/SCHEMA.md` (config
  item 6): `/wiki-file --whole-session` "always shows its page preview before Stage2" became
  "always asks for approval before any page is written", which is true of both harnesses (CC shows
  the page preview at its Step 3a; pi asks over the range at Step 0c). One tier-A file re-copied
  (`templates/SCHEMA.md`, byte-identical to `618350e` after EOL normalization); CC's other change
  in that commit (its `_KNOWN_CC_ONLY` test needle) is outside pi's copy-rule scope. Routed here
  by a sibling handoff. A wiki initialized before this change keeps the old sentence in its own
  `SCHEMA.md` (`/wiki-init` copies the template once; nothing rewrites existing wikis). Measured:
  `check_copy_rule.py` against `618350e` → 112 pi-side files, 108 compared, 4 excluded (tier C),
  7 adapted (tier B), exit 0 (same counts as at `6147672`).

- **Pin bump: `2ba6d5b` → `6147672`** (2026-12-03) — CC's "usability and context-use review
  remediation": a content search behind `search` and a read guard (CC hook), transcripts written
  as articles with a catalog of existing pages and an exchange window, `write_mode` from
  `session-plan`, page headers and two new gates, dated lines carried forward, `index.md` as a
  page catalog, `file` refusing an existing page, speaker headings, `--refile`, a note-offer hook,
  the `reads` verb, plain command blocks. 18 commits touch `plugins/llm-wiki/`; 47 files are in
  the copy-rule scope. Routed here by a sibling handoff. What each topic became on pi is under
  "Searching, articles and the filing range (pin `6147672`)" below.
  - Re-copied bit-for-bit (tier A, 38 files): the 20 modified files (`bin/llmwiki`,
    `llmwiki/core/wiki_index.py`, `llmwiki/ingest/{apply_finish,pi_log_project,transcript_floor}.py`,
    `llmwiki/read/query.py`, `llmwiki/write/write_tool.py`, `templates/{SCHEMA.md,index.md,wiki/README.md}`
    and ten tests), the 16 new files (`llmwiki/core/{catalog,history,note_offer,read_guard}.py`,
    `llmwiki/ingest/{cc_reads,page_frontmatter}.py` and ten tests), and
    `tests/test_cli_exit_codes.py` / `tests/test_session_plan.py` (listed as tier B, but identical to
    upstream). The two new hook tests (`tests/test_wiki_read_guard_hook.py`,
    `tests/test_note_offer_hook.py`) are copied too: they skip at import because their CC hook file
    does not exist here, like `tests/test_marker_hook.py`. `llmwiki/core/read_guard.py`,
    `llmwiki/core/note_offer.py` and `llmwiki/ingest/cc_reads.py` are vendored but unused by pi's TS.
  - Tier B (4 files): CC's diff applied by a three-way merge (`git merge-file`, base `2ba6d5b`).
    `llmwiki/cli.py` met two conflicts and `llmwiki/core/wiki_root_resolver.py` one, all in comment
    lines where CC rewrote wording that pi's own copy already words differently (`e5489da`:
    `bashReview` → `shellReview`); pi's comments were kept. `cc_log_project.py` and
    `ingest_driver.py` merged cleanly. `wiki_root_resolver.py` ends up unchanged.
  - Tier C: `tests/test_file_verb.py` and `tests/test_ingest_driver.py` took CC's diff `2ba6d5b..6147672`
    with `git apply` (applies cleanly; five cases in them failed against the re-vendored verbs
    before). `tests/test_marker_hook.py` is not ported: its new cases drive
    `hooks/wiki_marker_inject.py`, which pi does not have.
  - CC-only `tests/test_agents_tool_contract.py` and `tests/test_skill_command_surface.py` changed
    upstream and stay excluded; their pi pins are `src/read-and-article-surface.test.ts` (new) and
    updated cases in `src/command-surface.test.ts` and `src/check-exemption.test.ts`. No new
    CC-only path appeared, so `_KNOWN_CC_ONLY` is unchanged.
  - pi side: `src/skills/wiki-query/SKILL.md` (Step 1 content search, dated statements, Trigger (2),
    `exists` / `page_frontmatter`), the three agents, `src/prompts/wiki-{file,ingest-sessions,
    ingest-docs,lint}.md`, `src/skills/wiki-init/SKILL.md` (next-step line),
    `src/index.ts` (`wiki_write` returns `CARRIED history` lines; `[wiki-active]` carries the look-up
    command, via `src/activation-logic.ts`) and `scripts/check-exemption-charset.ts` (placeholders
    `<distinctive words>`, `<exchanges>`).
  - Not applicable (checked): the question skills' tool-free wording (`9855d86`) — pi's prompts and
    skills already carry the generalized wording and name no question tool (0 hits for
    `AskUserQuestion` under `src/`); the plain command blocks (`8adcb23`) — no `${VAR:+`, no
    `{ ` group and no `$(` inside a bash block under `src/` (pinned by
    `src/read-and-article-surface.test.ts`).

  Measured: `check_copy_rule.py` against `6147672` → 112 pi-side files, 108 compared, 4 excluded
  (tier C), 7 adapted (tier B), exit 0 (was 96 / 92 / 4 / 7). Package suite (pytest) 640 → 1468
  passed, 2 → 4 skipped. `npm test` (vitest) 107 → 154 passed in 13 files, with `dist/` built;
  `check-exemption-charset.ts --strict` rc 0. Python 3.12.11.

## Copy rule

The directories `llmwiki/`, `bin/`, `templates/`, `tests/` and the files `pyproject.toml`, `uv.lock`
are a bit-for-bit copy of the CC upstream (`ai-agent-toolkit/plugins/llm-wiki/`) — **after normalizing
line endings** (the CC repo stores several of these files CRLF, pi's LF; content is otherwise
identical) — **except for the paths listed in the two tables below**: files excluded outright
(never copied), files whose *comments/docstrings only* are adapted to pi, and files whose *code* is
intentionally different.

Do not modify tier-A (bit-for-bit) or tier-B (adapted) files directly — apply changes upstream first
(DEC-D/DEC-F), then re-copy and re-apply the adaptations. Tier-C files are pi's own content going
forward and may be edited directly.

**This is enforced, not just documented.** `scripts/check_copy_rule.py` (run with
`pnpm run check:copy-rule`) is the single
source of truth for which files are tier B (`ADAPTED_FILES`) or tier C (`EXCLUDED_CODE_FILES`);
the tables below are a human-readable mirror of that manifest, not the other way around —
if they ever disagree, the test wins and the tables are stale. The test compares against a
**pinned commit** (`_SYNC_REF`, currently `1057062`) rather than upstream's live `main`, so it
stays green between deliberate re-copies instead of failing on every unrelated upstream commit;
running it requires `LLMWIKI_CC_UPSTREAM_DIR` pointed at the **plugin directory** inside a local
clone of `ai-agent-toolkit` — i.e. `<clone>/plugins/llm-wiki`, not the clone root (unset, not a
directory, or not inside a git work tree → the whole module skips, so no absolute path is baked into
this repo). The plugin directory, not the root, is what the test's `git -C <dir>` calls resolve
`./llmwiki`, `./tests`, … against; pointing at the clone root does **not** skip and does **not**
error — every upstream lookup just comes back empty, so per-file comparisons all skip and the two
completeness checks fail with every path listed. A green or red run from that state means nothing
(measured 2026-08-11). It does not currently check for CC-only files absent from the pi tree (see
the CC-only census note below).

### Check the upstream user docs whenever `_SYNC_REF` changes

The upstream user docs are not copied. They are what the pi-studio manual
(`docs/manual/en/llm-wiki.md` and its `ja/` counterpart) is checked against, so diff them whenever
`_SYNC_REF` changes. `<old>` is its value before the re-copy, `<new>` its value after it:

```
git -C <path-to-ai-agent-toolkit> diff <old>..<new> -- plugins/llm-wiki/README.md plugins/llm-wiki/USER_GUIDE.md plugins/llm-wiki/REFERENCE.md
```

Decide for each change in the diff which of these it is:

- to be reflected in the manual
- not needed, because pi does not have the feature
- nothing to add, because the manual already says it or only the wording changed

The upstream docs describe the Claude Code plugin. Before you put a change in the manual, confirm
what pi does in the copied Python code or in `src/` (the commands and skills there are pi's own).

Record the decisions in the commit message of the re-copy, including when the diff is empty.

### Copy-rule exclusions (CC-environment-specific — never copied)

A small, file-level exclusion list. These upstream paths are CC-environment-specific and are **NOT**
copied into the pi tree. A re-copy operation MUST skip them (do not let a dumb overwrite resurrect
them).

| Excluded path | Why excluded | pi-side replacement |
|---|---|---|
| `tests/test_agents_tool_contract.py` | Encodes CC's environment-specific security contract (`tools == ["Read"]` — capitalized, single-tool) and reads defs from `packages/llm-wiki/agents/`. Incompatible with pi's contract (`read,grep` for extract / `read,wiki_write` for apply / `read` for lint — lowercase, multi-tool, apply keeps the typed `wiki_write` channel) and with pi's `src/agents/` layout. | `src/agents-tool-contract.test.ts` (vitest) — encodes pi's native agent contract. |
| `tests/test_skill_command_surface.py` | Walks CC's `skills/<dir>/SKILL.md` layout to pin the aliasless `/wiki-ingest-docs` rename. pi has no such layout: its write-bearing command surface lives in `src/prompts/*.md`, registered by `src/index.ts` via `resources_discover` — outside the copy-rule dirs entirely. | `src/command-surface.test.ts` (vitest) — pins pi's command surface and the absence of the pre-rename name. |
| `tests/test_sweep_skill_text.py` | Imports its helpers from `tests/test_skill_command_surface.py` (excluded above) and pins the sweep wording of CC's `skills/*/SKILL.md`. | none — pi adopts no sweep verb in its prompts. |
| `tests/test_sweep_capture_hook.py` | Reads CC's `hooks/hooks.json` and `hooks/wiki_sweep_capture.py`, a PostToolUse hook that saves each Stage reply. | none — pi has no `hooks/`; its Stage2 writes through `wiki_write`. |
| `tests/test_sweep_docs.py`, `tests/test_sweep_sessions.py`, `tests/sweep_support.py` | Every sweep the two test files play calls `capture` in the helper, which runs CC's `hooks/wiki_sweep_capture.py` as a subprocess; they fail here without it (38 failures measured 2026-12-04). | none — `sweep.py` is vendored but no pi test drives it. |

**b3-followup (2026-07-30) classified the remaining CC-only files.** Four were genuinely unported
(no pi test exercised the behavior at all, confirmed by grepping pi's whole test suite for the
symbols each CC test used) and are now ported verbatim as new bit-for-bit files:
`tests/test_ingest_driver_exit_codes.py`, `tests/test_ingest_shim_hint.py`, `tests/test_ledger.py`
(exit-code contracts for `ingest_driver`/`apply_finish`, the `bin/llmwiki-ingest` shim's verb-hint
guard, and the ledger module's pure data-layer unit tests — none of these overlapped with pi's
existing `test_cli_exit_codes.py` or `test_ledger_lifecycle.py`, which cover different entrypoints/
layers). The fifth, `tests/test_view_exit_codes.py`, was a **partial** overlap: 1 of its 5 scenarios
(no-marker → rc2) already existed as `test_marker_absent_errors`; the other 4 were merged into
`test_generate_wiki_view.py` (see the tier C table below) rather than kept as a separate file.
`check_copy_rule.py`'s CC-only completeness check enforces that
this classification stays exhaustive against future upstream additions.

### Adapted paths (tier B — comment/docstring only)

These files' **code is bit-for-bit identical** to upstream; only comments or docstrings were
reworded. Two rationales appear here: pointing at pi's own spec doc instead of CC's, and — added
in the 2026-08-08 `fa698e5` census — dropping sentences CC wrote *about* pi when it absorbed pi's
shared-core changes in `0a0e33a`. Those sentences ("CC has no shellReview", "Synced into this repo
as shared-core parity", a `pi-side` qualifier) describe pi from the outside and carry no
information for a pi reader, so pi keeps its original wording.
`scripts/check_copy_rule.py` enforces the boundary via `tokenize` (comments and
docstring-position strings stripped before comparison) — if a change here ever touches executable
code, that check fails.

| Adapted path | What changed |
|---|---|
| `llmwiki/cli.py` | Four comment hunks. CC's copy names pi's sandbox explicitly (`pi-studio Workspace Sandbox`) and adds "CC has no shellReview, so this is a shared-core sync, not a CC fix." — both are CC-vantage notes; pi keeps the shorter in-context wording. |
| `llmwiki/core/wiki_root_resolver.py` | One docstring: CC qualifies the E2E as `pi-side`, which is redundant inside pi's own tree. |
| `llmwiki/ingest/cc_log_project.py` | One comment: design-doc reference path (`_projects/llm-wiki/...` → `_projects/pi-extensions-dev/...`). |
| `llmwiki/ingest/ingest_driver.py` | `SYNC CONTRACT` comment block: dropped two CC-only sync points (`skills/inspect-cc-log`, `skills/revert` — pi has neither), reworded the canonical-copy note, updated the design-doc reference path. |
| `tests/test_cc_paths.py` | Module docstring: design-doc reference path. |
| `tests/test_cli_exit_codes.py` | One comment sentence CC appended when syncing this test in from pi: "Synced into this repo as shared-core parity (CC itself has no bashReview)." — true of CC's copy, not of pi's. |
| `tests/test_session_plan.py` | One comment block: design-doc reference path (also reorders a docstring bullet list back to upstream's order — that reorder was migration noise, not a deliberate adaptation, and was reverted). |

### Intentionally divergent code (tier C — excluded from bit-for-bit comparison)

Unlike the exclusion table above (files never copied at all), these ARE copy-rule files with a real
upstream counterpart, but the **code itself** is deliberately different — not just comments.

| Path | Why the code differs |
|---|---|
| `tests/test_ingest_driver.py` | Carries pi-specific verification cases (P3 `.jsonl` auto-kind gate, P6 `plan-fanout` `manifest_paths`, P5 `file`-verb byte-budget) ported individually instead of CC's content — see the `328ab0a` provenance entry above. |
| `tests/test_file_verb.py` | Carries pi-specific test content beyond CC's scope — see the `328ab0a` provenance entry above. |
| `tests/test_marker_hook.py` | Carries pi-specific marker-hook test content. Found undocumented during the 2026-07-30 WP-B″ census; this is its first recorded entry anywhere. |
| `tests/test_generate_wiki_view.py` | b3-followup (2026-07-30): gained 4 exit-code test functions merged in from CC's `tests/test_view_exit_codes.py` (`--serve` omitted / bad argv / `--help` / port-in-use). Was bit-for-bit before this merge — CC's 5th scenario (no-marker → rc2) was already covered here as `test_marker_absent_errors`, so this file absorbed the rest instead of a separate file being added. |

## Prerequisite

`uv` must be installed and on PATH.

The pi-ai and pi-coding-agent peers are `^1.5.0`. Standalone `typebox` is exact
`1.3.27` as both peer and development dependency, matching the exact `typebox` runtime
dependency of pi v1.5.2's coding-agent package (pi-ai and pi-schema pin it only as a
development dependency, pi-agent-core not at all); a caret range does not by itself keep
the installed copies aligned. Check actual per-consumer resolution and lock consistency;
declarations alone do not ensure one shared TypeBox version. `@sinclair/typebox` is a
separate dependency.

## Injection is skipped when `bash` is unavailable

`before_agent_start` injects `[wiki-active]` only into a session that can call `bash`.
A session whose selected tools lack `bash` (for example the `wiki-ingest-extract` /
`wiki-ingest-apply` subagents) gets no injection and no `resolve-root` / toggle
subprocess. A selected `bash` that the host hides from the model also counts as
unavailable: `systemPromptOptions.hiddenTools` lists it, as pi v1.1.0 does for every
active built-in and extension tool when `codemode.mode` is `"only"`. A host that does not
report `hiddenTools` is treated as hiding nothing.

A run started by an idle `pi.sendMessage(..., { triggerTurn: true })`, which pi 1.2 and later
also pass to `before_agent_start`, gets nothing either: the handler returns before any
`resolve-root` / toggle subprocess or injection, and does not consume a pending filing
marker, which stays for the next user run.

## Command surface: `/wiki-ingest` → `/wiki-ingest-docs` (renamed 2026-08-12)

**BREAKING, no alias.** `/wiki-ingest` is gone; the command is `/wiki-ingest-docs`. Synced
from the CC canonical (`ai-agent-toolkit` `7457805`), which organizes the command surface by
the OBJECT being filed rather than by pipeline weight: an external object → `ingest`, the
conversation's own product → `file`. `/wiki-ingest-sessions` keeps its name. The prompt file
moved with the command (`src/prompts/wiki-ingest-docs.md`), so `src/index.ts`'s
`resources_discover` registration moved too — `src/command-surface.test.ts` pins both, since
a registration pointing at a missing file fails silently at discovery time.

**`/wiki-file` and D11 (completed 2026-08-12, same day).** The rename initially left the
single-session Path A (`kind=fe_pi_log` with a bare sid) inside `/wiki-ingest-docs` as a
documented provisional exception, because this extension had no `/wiki-file` yet. It now
does, so that exception is gone and D11 is in force: **`/wiki-ingest-docs` never passes
`--kind`.** That is load-bearing, not tidiness — omitting the flag leaves `--kind=auto`,
which keeps the driver's fail-closed `.jsonl` gate REACHABLE on a docs sweep (the text
extension allowlist includes `.jsonl`, so `/wiki-ingest-docs ./docs/` can enumerate a
session log, and the gate refuses it per-file). An explicit `--kind=fe_b` resolves to the
same origin as auto, so its only effect would be to disarm that gate.

The escape hatches remain available to an OPERATOR on a direct CLI call — `--kind=fe_b` for
a genuine `.jsonl` DATA file, `--kind=fe_pi_log "<bare sid>"` for a one-off single-session
ingest — but neither is reachable through the command.

`/wiki-file` (`src/prompts/wiki-file.md`) files the RUNNING session. It runs
the same extract→apply core as `/wiki-ingest-docs`, through the same driver verbs, ledger
and transaction, with the source fixed to the running session. It is not `/wiki-ingest-docs`
with arguments fixed: it has its own range flags, `--refile`, a narrowing flow and a
pre-apply confirmation (Step 0c). It adds no new driver verb, ledger, or transaction
behavior. Three values are fixed:

| fixed | value | why |
|---|---|---|
| source | `session_id` from the injected `[wiki-active]` block | the user should not have to know their session id |
| `--kind` | `fe_pi_log` | the running session is a pi log; the `.jsonl` auto-kind gate is never reached |
| `--cutoff` | `last-user` | the invocation turn is an instruction about the wiki, not conversation content (D6/D13) |

Free text after the command NARROWS which turns are filed (FLOW B: `project-batch` for the
one sid → delete entries → `--turns`); it never switches pipeline. Deletions only — `begin`
re-hashes every surviving entry and refuses the whole ingest on a mismatch (D14), so the
channel is drop-only by construction. Filing is incremental: the turn ledger drops what a
prior run already owns, so re-running files only what is new.

**D7-pi — why the projector blanks invocation turns.** pi persists the EXPANDED prompt
template as the user's turn: `agent-session.ts` expands before the message is sent or
persisted, and `prompt-templates.ts` returns the `.md` body with frontmatter stripped and
trimmed. So typing `/wiki-file` writes this package's whole prompt body into the session log
as one user message whose first line is its H1. The D13 cutoff drops that turn for the run
that made it, but a cutoff is a projection-time cut, not a ledger entry — nothing marks the
turn as owned, so the NEXT run would file hundreds of lines of prompt text as conversation
content. Since re-running is the normal mode of use, it would compound.

`llmwiki/ingest/pi_log_project.py` therefore BLANKS such turns at extraction
(`_blank_command_invocations`, both channels, before hash assignment). Blank rather than
drop: the cutoff anchors on the last USER-role turn, so removing the turn would move the
anchor onto the user's last real question and delete the exchange the run exists to file.
A blanked turn is skipped by `project_from_turns` before the hash lookup — never rendered,
never in the ledger, never counted as `ledger_skipped`. Detection is a literal first-line
denylist ANDed with `role == "user"`; a third-party template's expansion is NOT detectable
and that residue is accepted. Fixed upstream first (`ai-agent-toolkit` `e6be64b`) and
re-vendored, per the copy rule. `src/command-surface.test.ts` pins the denylist against the
shipped prompts' H1s, so renaming a command cannot silently disarm the filter.

**D5 pre-apply confirmation (new).** Five contract sites already assumed this gate existed;
none of them did. Both sweep commands now ask ONCE at the batch head — before the first
`begin`, so a cancel needs no rollback — and state it applies to the whole input set:
`/wiki-ingest-docs` at Step 0b, `/wiki-ingest-sessions` at Step 3. `/wiki-file` asks the same
question before its single `begin` (Step 0c). The corresponding `finish`
steps say not to ask again. The gate is skipped when `write_mode` resolved to `implicit` —
except `/wiki-file --whole-session`, which always asks. `wiki-query`'s natural-language filing
path does not read `write_mode` at all: an answer the user already read is filed without a
question (its content is pre-approved; only the page name is generated), while content the
request also asks the model to produce is shown and filed only after explicit approval
(pin `6147672`).

Note where pi's gate sits relative to CC's: CC asks AFTER Stage2, showing the page list it is
about to write. pi cannot — its Stage2 worker stages through `wiki_write` inside the open
transaction, so there is no "manifest exists but nothing written" moment, and asking there
would hold `.llmwiki.lock` across the wait for the answer (a turn boundary, or a blocking question tool). pi buys transaction safety at the cost of
the page-list preview: the gate is over the INPUT (a conversation the user just had and can
see), while the write allowlist and the single transaction remain the gates over the OUTPUT.

pi itself has no question tool. When the host provides one (pi-studio's `ask_user`), the
commands ask with it; otherwise (the bare pi CLI) they ask by ending the turn with the
question, and the user's next message is the answer. Either way they proceed only on
explicit approval; an answer that adds conditions, a closed question or a failed question
tool cancels (updated 2026-11-15). A non-interactive caller therefore cannot
answer, which is why the question precedes any lock: such a run stops with nothing written.
It must never guess, never write, never self-promote to `write_mode=implicit`, and never
stall with a transaction open.

**F-6 (superseded 2026-11-12, pin `2ba6d5b`).** The `enumerate` loop passes each `files`
entry to `begin` unchanged. `enumerate` resolves a relative glob against the process CWD —
the session's working directory, not the wiki root — and reports that directory as `base`;
`begin` reads its source against the same CWD, so an entry is already the path it needs as
long as both run from the same working directory (the prompt forbids a `cd` in front of
either). The earlier fix prefixed `<wiki root>/` because `enumerate` used to emit
wiki-root-relative paths; with the new driver that prefix makes `begin` fail with
`source not readable`, which is why the prompt change and the re-vendored driver land in one
commit.

## Searching, articles and the filing range (pin `6147672`, 2026-12-03)

What a pi user meets after the `2ba6d5b` → `6147672` re-vendor. The Python verbs are the
vendored ones; the text and the one TS change that follow them are pi's own.

**The wiki is your project's memory, not the project itself.** Create the wiki in a directory
of its own (the pj `_projects/<project>/wiki/` or workspace `_llm-wiki/` scope, or another
folder; pass `--root <path>` for one elsewhere) and keep working from your project directory.
Do not make the root of the project you work in a wiki root (do not run `/wiki-init` there):
the wiki's own files (`SCHEMA.md`, `index.md`, `log.md`, `raw/`, `wiki/`) would mix with the
project's files, and the wiki overwrites `index.md` and appends to `log.md` there.

**Search is a content search.** `search "<root>" --q "<words>"` reads page bodies and prints
the best matches first, at most 10 (`--k N`): per page a `<tier> <rel_path>` line, a
`matched <m>/<n>: <term>, ...` line and `L<line> [<section heading>]: <matching line>` rows. No
match prints `[search] no page matched` on stderr (rc 0); a `--q` with no searchable word exits
64. `search_backend=qmd` keeps its own ranking in the same block shape and falls back to the
content search. `src/skills/wiki-query/SKILL.md` Step 1 describes exactly this, and the
`[wiki-active]` block now carries the one-line look-up command for the resolved root
(`composeLookupLine` in `src/activation-logic.ts`). Kana spelling variants and English
inflection do not match.

**No read guard on pi (not adopted).** CC denies a Grep, or a grep family command through
Bash/PowerShell, on a wiki's pages (`hooks/wiki_read_guard.py`, a PreToolUse hook over
`llmwiki/core/read_guard.py`). pi has no equivalent: the guard is an 891-line shell-command
parser reachable only through that CC hook file, so pi would need either a second TypeScript
implementation that must track it or a new pi-only Python entry point outside the vendored
directories (which pi-studio's package copy does not ship). The Stage1 extractor (`tools:
read,grep`) declares no `extensions:` line, and whether an extension handler reaches a child
session created that way is UNVERIFIED here. No measurement of a pi model grepping a wiki
instead of searching it was taken for this change. The text tells the model not to grep
(`wiki-query` Step 1, the `[wiki-active]` look-up paragraph); nothing enforces it. A guard
would be a separate change, decided with a measurement.

**Articles, not meeting notes.** The Stage1 extractor writes a `transcript` as the wiki's articles
(`src/agents/wiki-ingest-extract.md`, "Transcript: write the wiki's articles" — the section the
re-vendored `templates/SCHEMA.md` points at): present tense with the date a statement rests on,
events as `- YYYY-MM-DD:` bullets, an alternative not adopted said so next to the decision,
nothing that stops being true as the work moves on. It reads `catalog_path` (the existing pages
of the layer the origin writes, each with title and summary, that `begin` writes) and proposes
`op: update` for a subject the wiki already covers; every `edits[]` entry carries `title` and
`summary`. The Stage2 worker reads the existing page of its own cluster and updates it whatever
`op` says, copies dated lines exactly, and the engine adds back, under `## Earlier dated lines`,
any dated line of the overwritten page that the new content lacks (never a rejection).
`wiki_write` returns the engine's stderr notes `CARRIED history <page> <n> of <m>` with
`written:`; the worker hands them back and the orchestrator reports them. A new page gets code-set
root header keys (`provenance: derived`, `derived_origin: pi-log`, `doc_type: transcript`), and a
header the engine cannot read is rejected as `page_frontmatter` / `transaction_metadata`.
`index.md` becomes a page catalog (`| Page | Tier | Title | Summary |`) at the next write of an
existing wiki.

**Pi speaker headings.** A pi session log records no origin for a user message, so every user
message renders `**Human**:`, including the first message of a session started from a handoff and
text another agent session or the harness injected. The Stage1 text therefore tells the extractor
to judge from the content whether a `**Human**:` turn is the person's own words; only those can
approve a decision. (CC marks ten kinds of speaker for its own logs; pi's projector is unchanged.)

**`/wiki-file` range.** By default the last 1 exchange is filed (`begin --exchanges=1`),
`--last=<N>` files the last N (an exchange starts at a non-empty user turn),
`--whole-session` files every turn not filed yet, and `--refile` shows Stage1 again the turns this
session already owns in the ledger (a bare flag; the ledger records that a turn was shown to Stage1
once, not that a page came out of it). `--last` with `--whole-session` is a usage error before any
lock. `write_mode=...` and `apply_fanout_k=...` are taken out of the arguments before what is left
becomes the narrowing text, and `begin` receives `--write_mode` / `--apply_fanout_k` only for an
override the user gave. `--whole-session` always asks first, even under `write_mode=implicit`, and
the question is asked before `begin` like every pi confirmation. The vendored `templates/SCHEMA.md` says
`/wiki-file --whole-session` "always asks for approval before any page is written", which holds on
pi too, but the question differs from CC's: the proposed page list exists only after `begin` has
taken the lock and asking then would hold `.llmwiki.lock` across the wait, so pi asks over the
RANGE (and says that the list cannot be shown first). `/wiki-ingest-docs` for the same reason shows no per-file page
preview and takes the `write_mode` for its batch-head question from the arguments, else the
read-only `declare` verb; `/wiki-ingest-sessions` takes it from `session-plan`'s `write_mode`
(an explicit `write_mode=` override wins) and accepts `--refile` with one confirmation before any
lock. A filing that Stage1 turns into no page commits with 0 pages and records the turns as filed.

**`wiki-query` filing.** `file` refuses a page that already exists (`REJECTED exists`, rc 1,
nothing written) and a body that starts with a header it cannot read (`REJECTED page_frontmatter`);
neither is retried before the user chose — another page name, or `/wiki-file --last=<N>`. A new
conversation-filed page carries the three-key header. Content the request asks the model to produce
is shown and filed only on explicit approval, whatever `write_mode` says.

**Not adopted on pi.**

- The `reads` verb and `/wiki-reads`: `llmwiki reads <root> --sid <S>` reads Claude Code session
  logs only, so for a pi session id it ends at `NO-SESSION-LOG` (source inference, not run on pi);
  pi's extension emits no `[wiki:on]` directive either (only the `[wiki:off]` notice).
- The one-line `/wiki-file` offer after a project note is saved (CC's PostToolUse hook over
  `llmwiki/core/note_offer.py`): adopting it needs a `tool_result` handler that decides, in
  TypeScript, the pj scope, the toggle, the note path and a once-per-note memory, and pi has no
  main-thread signal in that event (CC checks `agent_id`), so a subagent's note save would raise
  the offer in the wrong session. `llmwiki/core/note_offer.py` stays in the vendored copy unused.

## `resolve-root` output format (changed 2026-08-07)

`llmwiki resolve-root` prints **one value per line** — the wiki root on line 1, the scope
on line 2:

```
C:/path/to/wiki
cwd
```

It previously printed a single tab-separated `<root>\t<scope>` line. **The tab form is
gone, not deprecated-but-accepted**; any reader must take line 1 as the root.

Line endings are **LF on every platform**. Each entrypoint's `main()` reconfigures
stdout/stderr with `newline="\n"`, so Windows text mode does not turn them into CRLF:
`llmwiki` (`cli.py`), `llmwiki-ingest` (`ingest/ingest_driver.py`), `llmwiki-view`
(`view/generate_wiki_view.py`), and the two project helpers
(`ingest/cc_log_project.py`, `ingest/pi_log_project.py`).

That is load-bearing rather than cosmetic — a reader that takes a line without stripping
(the shell's `read`, or the model transcribing a path out of stdout into a later command)
would otherwise get a value with an invisible trailing CR. For the two project helpers it
reaches further than framing: without `--output` they print the projected transcript
markdown to stdout, so CRLF would have rewritten line endings *inside the content*.

Two measured gaps this does **not** cover:

- The `bin/llmwiki-ingest` and `bin/llmwiki-view` shims print their own usage banner
  *before* delegating to the module `main()`, so that one banner is still CRLF on Windows.
  It is a stderr usage error carrying no value anyone reads back — left as is.
- The `--output` arm of the project helpers writes through `Path.write_text`, which also
  translates `\n` to `\r\n` on Windows (measured). Only the stdout arm was normalised.

The change exists to serve the shellReview exemption (below). The tab form only made sense
for a shell splitting the pair with `IFS=$'\t' read`, and that construct's `$` puts the
whole command outside the exemption's character allow-list. One value per line is read
back from stdout directly, with no separator to mis-split.

In-repo consumers, all updated together: `src/exec-bridge.ts` (`resolveRoot`),
`src/index.ts` (a second, inline parse in the `before_agent_start` handler — its failure
mode is silent dormancy, so it must never be missed), `src/cli-contract.test.ts`,
`src/resolve-root-sid.test.ts`, `tests/test_cli_exit_codes.py`, `tests/test_stdio_utf8.py`.
The shipped prompts/skills no longer carry those `read` blocks: the rewrite landed in the
same change as this section, which literalized every bundled-CLI call into the exemption's
`uv run --script "<path>" …` shape. While they still had them the degradation was harmless,
and measured: `read` took line 1, so `$WIKI_ROOT` got the correct root and only
`$WIKI_SCOPE` (display-only) went empty. That is exactly what the LF pin above bought —
with CRLF the same block put `<root>\r` into `$WIKI_ROOT` and every downstream call failed
to resolve. The pin outlives the `read` blocks because the model now transcribes those
paths itself (see above).

## `file --content-file` (added 2026-08-07)

The `file` verb takes the page body on STDIN by default. `--content-file <path>`
reads it from a file instead:

```
uv run --script <bin>/llmwiki file <root> <page> <title> --content-file <path>
```

STDIN remains the default and is unchanged — this is an additive flag. When
`--content-file` is given, STDIN is not read at all.

Three behaviours are deliberate and callers depend on them:

- **The temp file is deleted after it is read, but only when its basename starts
  with `llmwiki-body-`.** The body is *pre*-redaction text (`fe_a` redacts
  downstream of the read), so leaving it on disk would defeat redaction; and the
  agent callers this flag exists for have no delete tool, so telling them to clean
  up with `rm` would only move the sandbox confirmation prompt one command earlier.
  The name guard mirrors `project-batch-cleanup`'s — an unguarded unlink of a
  caller-supplied path would delete whatever was handed to it by mistake.
- **A missing path fails closed** (`NO-CONTENT-FILE`, exit 2) instead of falling
  back to STDIN. A silent fallback would file an empty page when the temp file went
  missing.
- **Every malformed use of the flag is `EX_USAGE`, never a fall-through to STDIN.**
  A trailing `--content-file` with no value, an empty `--content-file=`, and a
  misspelt flag (which lands in the positionals, and is caught by the exact-arity
  check on `<root> <page> <title>`) all fail before any write. The fall-through is
  the dangerous branch — with STDIN closed it reads `""` and files an *empty* page
  at exit 0. Note the arity check is what rejects an unknown option: `<title>` is
  free text and may itself begin with `--`, so a leading-`--` scan is not usable.

The delete happens **as soon as the body is read — before the filing can fail**, so a
caller retrying after *any* error (`NOT-A-WIKI`, `REJECTED`, a transaction failure)
must write the body out again first. That ordering is deliberate: a failure is exactly
the case where pre-redaction text would otherwise linger.

Why it exists: the STDIN form obliges the caller to write
`printf '%s' "<body>" | llmwiki file ...`, and a pipe puts the command outside
pi-studio's bundled-tooling shellReview exemption (below), so the FE-A filing path
raised a confirmation prompt every time.

## Checking shellReview exemption eligibility

```
pnpm --filter @gigamori/pi-llm-wiki run check-exemption            # report
pnpm --filter @gigamori/pi-llm-wiki run check-exemption --strict   # gate: exit 1 on an UNDECLARED failure
```

**`--strict` runs as part of this package's `pnpm test`**, so a newly-added command that
would raise a confirmation modal fails the suite instead of shipping unnoticed.

Some commands cannot be exempt and should not be — `floor-check` reads its candidates on
STDIN, and `wiki-view --serve` has to background itself. Declare those in place, on a line
above the command:

```
<!-- not-exempt: floor-check reads STDIN, so the pipe is unavoidable -->
```

A declared command is still evaluated and still appears in the report under
"Non-exempt, declared"; the marker only stops it from failing the gate. The reason is
required, so declaring leaves its own justification in the file. Without this, `--strict`
could never pass — which is why it sat unwired until 2026-08-08.

`scripts/check-exemption-charset.ts` scans every `uv run --script` invocation shipped in
`src/prompts/`, `src/agents/` **and** `src/skills/` and reports whether its command text
would qualify for pi-studio's Workspace Sandbox bundled-tooling exemption — the gate that
decides whether running the bundled CLI raises a confirmation modal.

The exemption is an AST predicate over the tree-sitter-bash parse of the command: one
top-level command with no redirect, assignment, operator (a trailing `&` included),
substitution or comment; literal `uv run --script`; `<P>` a single double-quoted string;
every later argument literal (a quoted glob such as `"*.md"` is literal, an unquoted
glob, brace, `~` or variable is not); and no Unicode space or control character other
than U+0020 anywhere in the command, newlines included.

Two caveats are load-bearing:

- The checker is a **hand-kept port of that AST predicate** —
  `isBundledToolingExemptPrepass` in pi-studio's `src/extensions/bash-prepass.ts`, together
  with the parts of that file's parse it reads. It parses with the same
  `web-tree-sitter` and `tree-sitter-bash` versions, pinned as devDependencies of this
  package. Nothing imports or links the two; **update this checker in the same changeset
  as the predicate in pi-studio's `bash-prepass.ts`.**
- It checks command **text** only. The real predicate additionally requires `<P>` to
  resolve under a host bundled-tooling root, which depends on the install location at run
  time — a line reported as exempt here is "exempt as far as the text goes".

Each `<...>` placeholder is replaced with a representative value for its kind before the
predicate runs — a bundled-style absolute Windows path for paths, `*.md` for `<glob>`,
`設計・実装「第2版」` for titles and queries, an alphanumeric id for session ids — so the
question answered is "once the model substitutes values of the expected kind, is this
command exempt?". The values stand for each kind's character range: the old checker
replaced every placeholder with the same plain word, so it counted the `enumerate` line
with a glob as exempt while pi-studio's character allow-list rejected it. A placeholder
the checker has no kind for makes its command non-exempt until it is added to
`PLACEHOLDER_KINDS`. A runtime value that itself carries a disallowed character — a title
containing U+3000, say — cannot be caught statically.

**An unreplaced placeholder no longer fails closed.** Under the old character allow-list,
a `<placeholder>` the model forgot to replace failed on `<` / `>` and raised the
confirmation modal. Under the AST predicate a quoted `"<title>"` is a literal string, so
the command stays exempt and the bundled CLI runs with an argument named `<title>` —
low harm, but silent. An unquoted `<x>` parses as a redirect and is not exempt. The
shipped exempt commands keep every placeholder inside double quotes, so each of them
stays exempt with its placeholders unreplaced.

## Read-only form: `createLlmWiki({ readOnly })`

A host that must let a user look up a wiki but never change it passes `readOnly`:

```ts
createLlmWiki({
  execTimeoutMs,
  agentDir,
  readOnly: {
    isReadableRoot: (absolutePath: string) => boolean,
    taskflowStateDir?: string,
  },
});
```

- `isReadableRoot` is the host's decision on whether a path is inside the folders the user may
  read. The extension has no notion of those folders; every wiki root it is about to search is
  given to this function as an absolute path. When the root's real path (symlink, junction)
  differs from the path as given, both are checked. A function that returns `false` for
  everything makes every search refuse.
- `taskflowStateDir` is the directory holding the session's taskflow state
  (`<dir>/<sessionId>.json`), the same value the host gives taskflow as `TASKFLOW_STATE_DIR`.
  When it is omitted the `TASKFLOW_STATE_DIR` environment variable of the process is used.
  A path with a `_projects` component or a blank value counts as no state directory.

The zero-arg default export (the pi CLI path) has no read-only form. Without `readOnly`
`createLlmWiki` behaves as before: the option is the only difference.

### Checking that a module has the read-only form: `LLM_WIKI_READ_ONLY_FORM`

The module exports `LLM_WIKI_READ_ONLY_FORM`, the version of the read-only form it implements
(a number; `1` now). A version of llm-wiki older than the read-only form does not know the
`readOnly` option: it ignores it and registers `wiki_init` and `wiki_write`. A host that must
never load the writing tools therefore passes `readOnly` only when the loaded module exports
`LLM_WIKI_READ_ONLY_FORM` with a version the host knows, and otherwise does not load the
extension at all. The number changes only when the meaning of the read-only form changes.

### What the read-only form registers

| Part | Default form | Read-only form |
|---|---|---|
| `wiki_init`, `wiki_write` tools | registered | not registered |
| `wiki_search` tool | not registered | registered: runs the `search` verb on a root the host accepts |
| `wiki_resolve_root` tool | not registered | registered: reports the session's wiki root, scope and `wiki:on\|off` state |
| `wiki:on\|off` | `llmwiki toggle` writes `<root>/.llmwiki.toggle.d/<sid>.off` | held in the memory of the session; no file, no `toggle` subprocess |
| `llm-wiki:file` marker | arms a filing directive | ignored |
| `session_start` | installs agent definitions into `<agentDir>/agents/` | does nothing: no handler |
| skills | `wiki-init`, `wiki-query`, `wiki-view`, `wiki-view-stop` | one `wiki-query` that searches with `wiki_search` and cannot file (`dist/skills/wiki-query-readonly/`) |
| prompts | lint, promote, reindex, ingest docs, ingest sessions, file | none |
| `[wiki-active]` injection | carries `llmwiki_bin_dir` and a `uv run` search command | names the `wiki_search` tool; no bin directory, no shell command; given to sessions without `bash` too |

The `search` verb runs inside the extension (a `uv run --script` subprocess started by the
tool), not through the model's `bash`. A host whose shell rules deny running scripts of the
extension's install directory therefore does not have to except that path.

### Root resolution

Precedence is the Python resolver's, without reading any `_projects/_state` of the working
folder:

1. an explicit `root` argument of a tool (scope `prompt`);
2. the project (`pj`) scope: the `project` of `<state dir>/<sessionId>.json`, then the first
   `<container>/<project>/wiki` that holds a `.llmwiki` marker, containers being
   `$TASKFLOW_PROJECT_ROOTS` split on `;` or `<cwd>/_projects`. With no state directory, no
   state file or no such wiki, the scope is skipped: the session does not fall back to the
   owner's state;
3. workspace, cwd and child scopes, through `llmwiki resolve-root` called without `--sid`.

A resolved root the host does not accept is treated as no wiki: `before_agent_start` injects
nothing and the tools refuse. The pj lookup is done in TypeScript because the vendored resolver
reads only `<cwd>/_projects/_state`; the vendored Python is not changed by this form.

### What it enforces, and what it does not

Enforced by the extension: no writing tool, hook or skill of this package is available;
`wiki:on|off` and the toggle bookkeeping stay in memory; a search whose root is rejected by
`isReadableRoot` is refused before any subprocess starts; a wiki whose `SCHEMA.md` config
selects `search_backend: qmd` is refused, because that backend builds and refreshes an index
inside the wiki (the check reads the marker's schema file for that line; it is a text match,
not the Python config parser).

Not enforced here:

- Reading the wiki's page files. After a search the model reads pages with the host's file
  tools, so what it can open is the host's readable-roots rule, not this package.
- Other tools and extensions the host loads, and `bash`. A model that can run commands can
  still run `llmwiki` verbs by hand; closing that is the host's shell rules.
- `uv`'s own cache and environment, which live outside the wiki.

## Configuration: `extensions/llm-wiki/config.json`

The pi CLI (the default export, or `createLlmWiki()` without `execTimeoutMs`) reads its
settings from a flat JSON object in two layers:

| Layer | Path | Read when |
|---|---|---|
| global | `<agentDir>/extensions/llm-wiki/config.json` | always |
| workspace | `<cwd>/.pi/extensions/llm-wiki/config.json` (pi's `CONFIG_DIR_NAME`) | only when pi trusts the project (`ctx.isProjectTrusted()`; headless runs need `--approve`) |

| Key | Value | Default | Workspace layer |
|---|---|---|---|
| `execTimeoutMs` | timeout of one llmwiki subprocess, in milliseconds; a positive finite number | `15000` | allowed |

A valid workspace value replaces the global one. A missing file is skipped silently. An
invalid value is reported with a warning and the layer below it is used; an unreadable
file or malformed JSON is reported and that whole file is ignored. Each distinct warning is
printed once per extension instance. No environment variable sets this key.

The files are read again on every call: when the session state is created, on every
`wiki_init` / `wiki_write` call, and in every `input` / `before_agent_start` handler. An
edit therefore applies to the next call without `/reload`. The `toggleBridge` that runs
`resolve-root` in `before_agent_start` keeps the value it was created with for the rest of
the session.

A host that passes `createLlmWiki({ execTimeoutMs })` fixes the value and the files are not
read; an invalid host value falls back to `15000`. pi-studio does this with its
`pi.llmWiki.execTimeoutMs` setting.

## Agent definitions are installed into the agent dir

On the first `session_start` of each session the extension copies its bundled agent
definitions (`wiki-ingest-extract`, `wiki-ingest-apply`, `wiki-lint`) from `dist/agents/`
into `<agentDir>/agents/`. The copy is idempotent (identical content is never rewritten)
and definitions are not removed on uninstall.

`<agentDir>` comes from the host when it passes `createLlmWiki({ agentDir })`. Otherwise
(the zero-arg default export / `createLlmWiki()` path used by the pi CLI) it is resolved
lazily through pi's own `getAgentDir()`, so it defaults to `~/.pi/agent` and **follows
`PI_CODING_AGENT_DIR`** when that variable is set. Relocating the agent dir therefore
relocates the installed agent defs as well; copies left in a previous agent dir are not
cleaned up and stay visible to any pi run still pointing at it.

Hosts that vendor this package physically rather than installing it — pi-studio copies it
into the VSIX at `dist/node_modules/@gigamori/pi-llm-wiki/` — **must** pass `agentDir` and
`execTimeoutMs`. There is no ancestor `node_modules` at that location, so the lazy
`import("@earendil-works/pi-coding-agent")` in the fallbacks (`getAgentDir()`, and
`CONFIG_DIR_NAME` for the config files) cannot resolve. For the same
reason this package must never gain a *static* runtime import of that peer dependency: it
would break the vendored copy at module load, disabling the extension entirely.

## Two-stage ingest: subagent dispatch requirements

The ingest core (`/wiki-ingest-docs`, `/wiki-ingest-sessions`) dispatches two subagents —
`wiki-ingest-extract` (Stage1) and `wiki-ingest-apply` (Stage2) — through the
`@gigamori/pi-subagent` extension. For the Stage2 apply worker to receive its typed
`wiki_write` gate tool in its isolated child session, a deployer MUST ensure all of:

1. `@gigamori/pi-subagent` is loaded (it provides the dispatch tool).
2. **This package is installed as a settings package** (`pi install <path-to-this-package>`),
   not merely loaded ad-hoc with `-e`. The subagent builds its child-extension catalog from
   settings `packages` only; `-e` ad-hoc extensions are excluded, so an apply worker
   dispatched while llm-wiki is only `-e`-loaded cannot load llm-wiki and `wiki_write` is
   dropped (Stage2 fails with "could not find `wiki_write` tool"). See the subagent package's
   README ("Frontmatter `extensions:`") for the mechanism.
3. The apply agent def declares `extensions: "@gigamori/pi-llm-wiki"` (already set in
   `src/agents/wiki-ingest-apply.md`). This is what makes the dispatched child load llm-wiki
   and register `wiki_write`. Keep the value **quoted** — YAML forbids an unquoted plain
   scalar starting with `@`, and unquoted the whole agent def fails to parse.

Verification caveat: under headless `pi -p`, if any of the above is missing, a capable
orchestrator model may silently do both stages inline and still print `committed`, masking
the dispatch failure. Confirm real dispatch (e.g. dispatch `wiki-ingest-apply` directly and
check its toolset includes `wiki_write`), not just the commit.
