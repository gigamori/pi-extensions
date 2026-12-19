"""CLAUDE_CONFIG_DIR-aware resolution of the CC session-log universes.

ONE resolution rule shared by every reader of the CC session logs in this
package — `ingest_driver`'s rglob-based sid / project-dir lookup and the DuckDB
views loaded by `cc_log_project` and `ingest_driver` — so the readers cannot
drift apart.

Semantics replicate what Claude Code itself does with the env value (verified
2026-07-28 on Windows with a headless `claude -p` against an isolated config
dir; see `_projects/harness-taskflow/project-notes/specs/claude-config-dir-support.md`
§1.1):

  * the value is LITERAL — no `~`-expansion and no env-var expansion. A relative
    value resolves against the process cwd (`os.path.abspath`), exactly as CC
    resolves it. Expanding `~` here would point at a different place than the
    one CC actually writes to.
  * only the built-in default `~/.claude` is expanduser'd.

Readers scan the UNION `[<env value>, ~/.claude]` with the env universe FIRST,
so first-wins lookups give the env universe priority while a missed env var, a
half-finished migration, or a VS Code extension host started with a different
environment still resolves.

SQL injection contract (see `cc_views.sql` and its canonical sibling
`skills/inspect-cc-log/scripts/views.sql`): the views keep a single literal
anchor glob so the file stays valid SQL that can be pasted into a DuckDB CLI as
is. `apply_cc_projects_glob` rewrites that one literal after the file is read
and BEFORE it is executed. With no env var set the text is returned unchanged
(byte-identical), so the default environment behaves exactly as before.
"""

from __future__ import annotations

import os
from pathlib import Path

_ENV_VAR = "CLAUDE_CONFIG_DIR"
_DEFAULT_CONFIG_DIR = "~/.claude"
_PROJECTS = "projects"
_GLOB_TAIL = "**/*.jsonl"

# The default-universe glob as it appears in the views, and the exact quoted
# literal `apply_cc_projects_glob` replaces. It occurs EXACTLY once in the SQL
# (the header comment mentions the same path WITHOUT quotes, so it is not a
# match) — `tests/test_cc_paths.py` asserts that.
CC_PROJECTS_DEFAULT_GLOB = "~/.claude/projects/**/*.jsonl"
CC_PROJECTS_GLOB_ANCHOR = f"'{CC_PROJECTS_DEFAULT_GLOB}'"


def _env_config_dir() -> str | None:
    """The `$CLAUDE_CONFIG_DIR` value as CC resolves it, or None when unset.

    Literal + `os.path.abspath` (cwd-relative), never expanduser'd — see the
    module docstring.
    """
    raw = os.environ.get(_ENV_VAR, "").strip()
    return os.path.abspath(raw) if raw else None


def _default_projects_root() -> Path:
    return Path(os.path.expanduser(_DEFAULT_CONFIG_DIR)) / _PROJECTS


def _escape_glob_dir(dir_path: str) -> str:
    """Escape glob metacharacters in a literal directory path for DuckDB.

    DuckDB treats the WHOLE injected string as a glob, while `_has_logs` treats
    the root as a literal path (pathlib globs only the pattern part). A config
    dir containing `[` or `]` (legal in Windows dir names) therefore passed the
    existence filter but matched nothing in DuckDB, aborting CREATE VIEW (probed
    2026-07-29, duckdb 1.5.5). Wrapping each of `[]*?` in a character class
    (`[` -> `[[]`) makes DuckDB match it literally (probed); `*`/`?` can occur
    in POSIX dir names only.
    """
    return "".join("[" + ch + "]" if ch in "[]*?" else ch for ch in dir_path)


def cc_projects_roots() -> list[Path]:
    """The CC `projects` dirs to scan: `[$CLAUDE_CONFIG_DIR, ~/.claude]`, env first.

    Deduped by containment (normcased path components), not just equality, so
    an env value pointing at the default dir — or nested inside it — yields a
    single root. Callers that take the first match get env-universe priority.
    """
    return [root for root, _glob in _cc_projects_universes()]


def _norm_parts(root: Path) -> tuple[str, ...]:
    """A root as normcased path components — the unit of root comparison.

    Comparing components rather than the joined string keeps `<x>/projectsX`
    from reading as nested under `<x>/projects`.
    """
    return tuple(os.path.normcase(part) for part in root.parts)


def _covers(outer: tuple[str, ...], inner: tuple[str, ...]) -> bool:
    """True when an `<outer>/**` glob already matches everything under `inner`.

    Equality counts — a root covers itself.
    """
    return inner[: len(outer)] == outer


def _cc_projects_universes() -> list[tuple[Path, str]]:
    """`[(projects_root, duckdb_glob), ...]` in scan order (env first).

    Dedup is not cosmetic — DuckDB reads a glob list once per entry, so a root
    read twice DOUBLES every row of it. Equality alone does not catch that:
    every root is globbed as `<root>/**/*.jsonl`, so a root NESTED under the
    other is read twice as well — e.g. `$CLAUDE_CONFIG_DIR` pointed inside
    `~/.claude/projects`. Only maximal roots are kept; dropping a covered root
    loses no file because the covering root's glob already matches it.

    The default universe keeps its `~/...` glob literal rather than an absolute
    path: DuckDB expands `~` itself (`USERPROFILE` on Windows, matching
    `os.path.expanduser` — probed 2026-07-29), and the views' contract is that no
    absolute path is baked in.
    """
    universes: list[tuple[Path, str]] = []

    def add(root: Path, glob: str) -> None:
        parts = _norm_parts(root)
        if any(_covers(_norm_parts(kept), parts) for kept, _g in universes):
            return
        universes[:] = [(kept, kept_glob) for kept, kept_glob in universes
                        if not _covers(parts, _norm_parts(kept))]
        universes.append((root, glob))

    env = _env_config_dir()
    if env:
        root = Path(env) / _PROJECTS
        add(root, f"{_escape_glob_dir(root.as_posix())}/{_GLOB_TAIL}")
    default = _default_projects_root()
    add(default, CC_PROJECTS_DEFAULT_GLOB)
    return universes


def _has_logs(projects_root: Path) -> bool:
    """True when at least one `*.jsonl` lives under `projects_root`.

    DuckDB raises `IOException: No files found that match the pattern` — at
    CREATE VIEW time, killing the whole view stack — for ANY glob in a glob list
    that matches nothing, and an existing-but-empty dir counts as nothing
    (probed 2026-07-29, duckdb 1.5.5). So an empty universe must be filtered out
    before it reaches the SQL. `**` matches zero directories in both pathlib and
    DuckDB (probed), which makes this check equivalent to what DuckDB will read.
    """
    try:
        return next(projects_root.glob(_GLOB_TAIL), None) is not None
    except OSError:
        return False


def apply_cc_projects_glob(sql: str) -> str:
    """Point the views' base glob at every CC log universe that has logs.

    With `$CLAUDE_CONFIG_DIR` unset the input is returned UNCHANGED (byte for
    byte). With it set, the single anchor literal becomes a DuckDB glob LIST of
    the universes that actually contain logs, env universe first. When neither
    universe has logs, the highest-priority root's glob alone is injected: the
    read still fails as it would today, but the error names the configured dir
    instead of misdirecting at `~/.claude`.
    """
    if _env_config_dir() is None:
        return sql
    universes = _cc_projects_universes()
    globs = [glob for root, glob in universes if _has_logs(root)]
    if not globs:
        globs = [universes[0][1]]
    listed = ", ".join("'" + glob.replace("'", "''") + "'" for glob in globs)
    return sql.replace(CC_PROJECTS_GLOB_ANCHOR, f"[{listed}]")


def session_project_dirs(sids: "list[str]") -> list[Path]:
    """The CC project dirs that hold a top-level `<sid>.jsonl` for any of `sids`.

    One shallow listing per project dir under each root of `cc_projects_roots()`
    (env universe first), never a walk of the session files. Result is sorted
    within a root and deduped; an empty list means no sid has a session file.
    A session's own file, its `<sid>/subagents/agent-*.jsonl` children and its
    fork copies are read by globbing the returned dirs.
    """
    wanted = {f"{sid}.jsonl" for sid in sids}
    found: list[Path] = []
    for root in cc_projects_roots():
        try:
            children = sorted(p for p in root.iterdir() if p.is_dir())
        except OSError:
            continue
        for child in children:
            try:
                names = set(os.listdir(child))
            except OSError:
                continue
            if names & wanted and child not in found:
                found.append(child)
    return found


def apply_project_dirs_glob(sql: str, project_dirs: "list[Path]") -> str:
    """Point the views' base glob at `project_dirs` only (a DuckDB glob list).

    Every dir must hold at least one `*.jsonl` (DuckDB aborts the whole view
    stack on a glob that matches nothing), so the caller passes dirs from
    `session_project_dirs`.
    """
    globs = [f"{_escape_glob_dir(d.as_posix())}/{_GLOB_TAIL}" for d in project_dirs]
    listed = ", ".join("'" + g.replace("'", "''") + "'" for g in globs)
    return sql.replace(CC_PROJECTS_GLOB_ANCHOR, f"[{listed}]")


def read_cc_views_sql_for_dirs(path: Path, project_dirs: "list[Path]") -> str:
    """Read a cc-views SQL file with its base glob narrowed to `project_dirs`."""
    return apply_project_dirs_glob(path.read_text(encoding="utf-8"), project_dirs)


def read_cc_views_sql(path: Path) -> str:
    """Read a cc-views SQL file and apply the glob injection (the loader path).

    Every loader of `cc_views.sql` goes through this so the three call sites
    cannot diverge.
    """
    return apply_cc_projects_glob(path.read_text(encoding="utf-8"))
