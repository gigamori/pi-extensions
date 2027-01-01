#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Enforce the llm-wiki README "Copy rule" against the real CC upstream.

`llmwiki/`, `bin/`, `templates/`, `tests/`, `pyproject.toml` and `uv.lock` are
a copy of the CC upstream (`ai-agent-toolkit/plugins/llm-wiki/`) in three tiers:

  - tier A: bit-for-bit after line-ending normalization (everything not in B or C)
  - tier B: comments/docstrings may differ (verified via `tokenize`); code,
    string literals, and assertions must still match token-for-token
  - tier C: intentionally different code — excluded from comparison, but the
    exclusion itself is enforced, so a file cannot silently drift onto the list

A tier B or C entry that is identical to upstream is a finding: remove the entry
so the file goes back to tier A. Otherwise it could drift again unnoticed.

This module is the single manifest. The README's tables mirror it, not the other
way around; update both when either changes.

The upstream tree location is never hardcoded: it comes from
`LLMWIKI_CC_UPSTREAM_DIR`. Unset or missing, the whole check skips, so no
absolute path is baked into the repo and an environment without the sibling
checkout does not fail.

Content is read via `git show <_SYNC_REF>:<path>`, never the live working tree.
Pinning to a commit keeps the question scoped to "did we introduce a non-comment
change", not "has upstream moved since" — upstream movement is a re-copy
trigger, acted on by bumping `_SYNC_REF`, not a failure of this check.

Bump `_SYNC_REF` only together with a real re-copy of every newly diverged tier
A file — never to silence a failure.

Both manifests below must stay exhaustive. `_KNOWN_CC_ONLY` records every CC-side
path with no pi counterpart, so a new upstream file is triaged rather than
silently skipped; `_KNOWN_PI_ONLY` is its mirror, so a pi-only file added to a
copy-rule directory cannot pass every check simply by having nothing to compare
against. A tier C entry needs a genuine "pi behaves differently here" reason, not
"nobody re-synced this file".

This is a lint, not a test: it enforces one invariant across many files rather
than asserting a unit's behaviour. Run it with `pnpm run check:copy-rule`.
"""

from __future__ import annotations

import io
import os
import subprocess
import sys
import tokenize
from pathlib import Path

_SYNC_REF = "09fa7b2"

_ENV_VAR = "LLMWIKI_CC_UPSTREAM_DIR"

_PI_ROOT = Path(__file__).resolve().parents[1]

_COPY_RULE_DIRS = ("llmwiki", "bin", "templates", "tests")
_COPY_RULE_ROOT_FILES = ("pyproject.toml", "uv.lock")

ADAPTED_FILES = frozenset(
    {
        "llmwiki/cli.py",
        "llmwiki/core/wiki_root_resolver.py",
        "llmwiki/ingest/cc_log_project.py",
        "llmwiki/ingest/ingest_driver.py",
    }
)

EXCLUDED_CODE_FILES = {
    "tests/test_generate_wiki_view.py": (
        "merged in the non-overlapping exit-code scenarios from CC's "
        "tests/test_view_exit_codes.py (--serve omitted, bad argv, --help, "
        "port-in-use); the remaining CC scenario (no-marker -> rc2) was already "
        "covered here under a different name, so pi never gained a standalone "
        "test_view_exit_codes.py file"
    ),
}

_KNOWN_CC_ONLY = {
    "tests/test_agents_tool_contract.py": (
        "excluded outright — see the README's Copy-rule exclusions table "
        "(CC-environment-specific security contract, incompatible with pi's "
        "agent contract and src/agents/ layout)"
    ),
    "tests/test_view_exit_codes.py": (
        "merged, not copied as its own file — see "
        "EXCLUDED_CODE_FILES['tests/test_generate_wiki_view.py'] above"
    ),
    "tests/test_skill_command_surface.py": (
        "excluded outright — it walks CC's `skills/<dir>/SKILL.md` layout, which "
        "pi does not have: pi's write-bearing command surface lives in "
        "`src/prompts/*.md` registered by `src/index.ts` (resources_discover), "
        "outside the copy-rule dirs entirely. The same contract is pinned "
        "pi-natively in `src/command-surface.test.ts`"
    ),
    "tests/test_sweep_skill_text.py": (
        "excluded outright — it imports its helpers from "
        "`tests/test_skill_command_surface.py` (itself CC-only, above) and pins "
        "the sweep wording of CC's `skills/*/SKILL.md`; pi adopts no sweep verb in "
        "its prompts, so there is no pi text for it to pin"
    ),
    "tests/test_sweep_capture_hook.py": (
        "excluded outright — it reads `hooks/hooks.json` and "
        "`hooks/wiki_sweep_capture.py`, a CC PostToolUse hook that saves each "
        "Stage reply; pi has no `hooks/` and its Stage2 writes through "
        "`wiki_write`, not a saved reply"
    ),
    "tests/test_sweep_docs.py": (
        "excluded outright — every case that plays a sweep calls `capture` in "
        "`tests/sweep_support.py`, which runs CC's `hooks/wiki_sweep_capture.py` as a "
        "subprocess; pi has no `hooks/`, so 22 of its cases fail here (measured "
        "2026-12-04; with the hook file placed, all pass)"
    ),
    "tests/test_sweep_sessions.py": (
        "excluded outright — same reason as `tests/test_sweep_docs.py`: it plays "
        "sweeps through `tests/sweep_support.py`'s `capture`, which needs CC's "
        "`hooks/wiki_sweep_capture.py`; 16 of its cases fail without it"
    ),
    "tests/sweep_support.py": (
        "excluded outright — the shared helper of the three CC-only sweep test "
        "files above; it names `hooks/wiki_sweep_capture.py` as `HOOK`, and nothing "
        "else under pi's `tests/` imports it"
    ),
}

_KNOWN_PI_ONLY: dict[str, str] = {}


def _upstream_files_at_sync_ref(upstream_root: Path) -> list[str]:
    """Every path (posix, relative) under the copy-rule dirs at `_SYNC_REF`."""
    args = ["git", "-C", str(upstream_root), "ls-tree", "-r", "--name-only", _SYNC_REF, "--"]
    args += [f"./{d}" for d in _COPY_RULE_DIRS] + [f"./{f}" for f in _COPY_RULE_ROOT_FILES]
    proc = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        return []
    return [line for line in proc.stdout.splitlines() if line]


def _upstream_root() -> Path | None:
    raw = os.environ.get(_ENV_VAR, "").strip()
    if not raw:
        return None
    root = Path(raw)
    if not root.is_dir():
        return None
    probe = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--is-inside-work-tree"],
        capture_output=True,
    )
    return root if probe.returncode == 0 else None


def _iter_copy_rule_files() -> list[Path]:
    """Every pi-side file (relative path) the copy rule covers."""
    rel_paths: list[Path] = []
    for rel in _COPY_RULE_ROOT_FILES:
        if (_PI_ROOT / rel).is_file():
            rel_paths.append(Path(rel))
    for d in _COPY_RULE_DIRS:
        base = _PI_ROOT / d
        if not base.is_dir():
            continue
        for p in base.rglob("*"):
            if not p.is_file():
                continue
            if "__pycache__" in p.parts or p.suffix == ".pyc":
                continue
            rel_paths.append(p.relative_to(_PI_ROOT))
    return sorted(rel_paths)


def _normalize(raw: bytes) -> bytes:
    """CRLF/CR normalized to LF (tier A comparison unit)."""
    return raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _read_pi_normalized(rel_path: Path) -> bytes:
    return _normalize((_PI_ROOT / rel_path).read_bytes())


def _read_upstream_normalized(upstream_root: Path, rel_path: Path) -> bytes | None:
    """Content at `_SYNC_REF:<rel_path>` in the upstream repo, or None if the
    path did not exist at that ref.

    `:./<path>` (not `:<path>`) is required — plain `<ref>:<path>` resolves
    `<path>` relative to the git repo's TOP-LEVEL dir, but `upstream_root` here
    is a subdirectory of the actual repo. The `./` prefix makes git resolve
    relative to `-C`'s cwd instead.
    """
    proc = subprocess.run(
        ["git", "-C", str(upstream_root), "show", f"{_SYNC_REF}:./{rel_path.as_posix()}"],
        capture_output=True,
    )
    if proc.returncode != 0:
        return None
    return _normalize(proc.stdout)


def _strip_comments_and_docstrings(source: bytes) -> list[tuple]:
    """Token stream with COMMENT and docstring-position STRING tokens removed,
    for tier B (Python only).

    A STRING token opens a new logical line (module/class/function docstring
    position) when the previous token was NEWLINE/INDENT, OR when it was NL
    while bracket depth is 0. Depth tracking is required: without it, an `NL`
    from a physical line break INSIDE an open paren also looks like a fresh
    logical line, so a string argument split across lines would be
    misclassified as a docstring and silently excluded from the comparison.
    Every other STRING is kept verbatim. This is slightly over-lenient — a bare
    depth-0 string-expression statement is also dropped — but that only widens
    tier B's tolerance for a construct with no runtime effect either way.
    """
    kept: list[tuple] = []
    prev_toktype = tokenize.INDENT
    depth = 0
    for tok in tokenize.generate_tokens(io.StringIO(source.decode("utf-8")).readline):
        if tok.type == tokenize.COMMENT:
            continue
        if tok.type == tokenize.OP and tok.string in "([{":
            depth += 1
        elif tok.type == tokenize.OP and tok.string in ")]}":
            depth -= 1
        if tok.type == tokenize.STRING and (
            prev_toktype in (tokenize.INDENT, tokenize.NEWLINE)
            or (prev_toktype == tokenize.NL and depth == 0)
        ):
            prev_toktype = tok.type
            continue
        if tok.type in (tokenize.NL, tokenize.NEWLINE, tokenize.INDENT, tokenize.DEDENT, tokenize.ENCODING):
            prev_toktype = tok.type
            continue
        kept.append((tokenize.tok_name[tok.type], tok.string))
        prev_toktype = tok.type
    return kept


def _check_manifests_are_current(findings: list[str]) -> None:
    for rel in EXCLUDED_CODE_FILES:
        if not (_PI_ROOT / rel).is_file():
            findings.append(f"tier C entry {rel} no longer exists — remove it from the manifest")
    for rel in ADAPTED_FILES:
        if not (_PI_ROOT / rel).is_file():
            findings.append(f"tier B entry {rel} no longer exists — remove it from the manifest")


def _check_exceptions_still_differ(upstream: Path, findings: list[str]) -> None:
    for tier, manifest, entries in (
        ("B", "ADAPTED_FILES", ADAPTED_FILES),
        ("C", "EXCLUDED_CODE_FILES", EXCLUDED_CODE_FILES),
    ):
        for rel in sorted(entries):
            if not (_PI_ROOT / rel).is_file():
                continue
            if _read_pi_normalized(Path(rel)) == _read_upstream_normalized(upstream, Path(rel)):
                findings.append(
                    f"tier {tier} entry {rel} is identical to upstream at {_SYNC_REF} — "
                    f"remove it from {manifest} (and from the README's Copy rule table)"
                )


def _check_files(upstream: Path, all_files: list[Path], findings: list[str]) -> int:
    compared = 0
    for rel_path in all_files:
        rel_str = str(rel_path).replace(os.sep, "/")
        if rel_str in EXCLUDED_CODE_FILES:
            continue
        cc_norm = _read_upstream_normalized(upstream, rel_path)
        if cc_norm is None:
            continue
        compared += 1
        pi_norm = _read_pi_normalized(rel_path)
        if pi_norm == cc_norm:
            continue
        if rel_str not in ADAPTED_FILES:
            findings.append(
                f"{rel_str}: differs from upstream but is not in ADAPTED_FILES (tier B) "
                f"or EXCLUDED_CODE_FILES (tier C) — either revert to upstream, or record "
                f"the adaptation in this manifest (and the README's Copy rule table)"
            )
            continue
        if rel_path.suffix != ".py":
            findings.append(
                f"{rel_str}: in ADAPTED_FILES (comment-only tier) but is not a .py file — "
                f"either write a format-specific comparator or move it to EXCLUDED_CODE_FILES"
            )
            continue
        if _strip_comments_and_docstrings(pi_norm) != _strip_comments_and_docstrings(cc_norm):
            findings.append(
                f"{rel_str}: differs from upstream beyond comments/docstrings — this is a "
                f"tier B (adapted) entry, so only comment/docstring text may differ. Move it "
                f"to EXCLUDED_CODE_FILES if the code itself must diverge"
            )
    return compared


def _check_completeness(upstream: Path, all_files: list[Path], findings: list[str]) -> None:
    pi_files = {str(p).replace(os.sep, "/") for p in all_files}
    upstream_files = set(_upstream_files_at_sync_ref(upstream))

    cc_only = upstream_files - pi_files
    unclassified = cc_only - set(_KNOWN_CC_ONLY)
    if unclassified:
        findings.append(f"CC-only path(s) not triaged in _KNOWN_CC_ONLY: {sorted(unclassified)}")
    stale = set(_KNOWN_CC_ONLY) - cc_only
    if stale:
        findings.append(
            f"_KNOWN_CC_ONLY entries that are no longer CC-only (now exist on both sides, "
            f"or vanished from upstream at {_SYNC_REF}) — remove them: {sorted(stale)}"
        )

    pi_only = pi_files - upstream_files
    unclassified = pi_only - set(_KNOWN_PI_ONLY)
    if unclassified:
        findings.append(
            f"pi-only path(s) under copy-rule dirs not recorded in _KNOWN_PI_ONLY: "
            f"{sorted(unclassified)} — either this is a copy-rule violation (a pi-only "
            f"file where a bit-for-bit CC copy is expected) or a legitimate pi-native "
            f"addition that needs a manifest entry explaining why"
        )
    stale = set(_KNOWN_PI_ONLY) - pi_only
    if stale:
        findings.append(
            f"_KNOWN_PI_ONLY entries that are no longer pi-only (now exist on both sides, "
            f"or were removed from pi) — remove them: {sorted(stale)}"
        )


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

    upstream = _upstream_root()
    if upstream is None:
        print(
            f"[check-copy-rule] skipped: {_ENV_VAR} is unset, not a directory, "
            f"or not inside a git work tree",
            file=sys.stderr,
        )
        return 0

    probe = subprocess.run(
        ["git", "-C", str(upstream), "cat-file", "-t", _SYNC_REF],
        capture_output=True,
    )
    if probe.returncode != 0:
        print(
            f"[check-copy-rule] {_SYNC_REF} is not a valid object in {upstream} — "
            f"the pinned sync ref is unreachable, so nothing can be compared. Fetch the "
            f"upstream history or bump _SYNC_REF together with a real re-copy.",
            file=sys.stderr,
        )
        return 1

    all_files = _iter_copy_rule_files()
    findings: list[str] = []
    _check_manifests_are_current(findings)
    _check_exceptions_still_differ(upstream, findings)
    compared = _check_files(upstream, all_files, findings)
    _check_completeness(upstream, all_files, findings)

    print(
        f"[check-copy-rule] {len(all_files)} pi-side files under the copy-rule dirs, "
        f"{compared} compared against {_SYNC_REF}, "
        f"{len(EXCLUDED_CODE_FILES)} excluded (tier C), {len(ADAPTED_FILES)} adapted (tier B)",
        file=sys.stderr,
    )
    if findings:
        print("[check-copy-rule] copy-rule violations:", file=sys.stderr)
        for f in findings:
            print(f"  {f}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
