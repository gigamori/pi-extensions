# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Judge whether a saved project note should prompt a one-line `/wiki-file` offer.

Called by `hooks/wiki_note_offer.py` (PostToolUse, matcher `Write|Edit`) with the hook's
stdin JSON as a dict. `check()` returns the `additionalContext` cue, or None when no
offer is due. The hook stays thin; every judgement lives here so it can be tested
without `hooks/`.

The checks run cheapest first and any miss returns None:

    1. no `agent_id` in the input (an offer is for the main thread only)
    2. a `session_id` is present (the offer is once per note per session)
    3. `tool_input.file_path` is `<...>/project-notes/specs/<name>.md` or
       `<...>/project-notes/investigations/<name>.md`, `index.md` excluded
       (`\\` and `/` are alike)
    4. the wiki resolves through the pj scope for this session
    5. the wiki is on for this session (`wiki_toggle.is_on`)
    6. the note lies inside `<wiki root>.parent / "project-notes"`, both sides resolved
       and compared case-insensitively where the platform's paths are
    7. the note has not been offered in this session yet

State: `<wiki root>/.llmwiki.offer.d/<session_id>`, one note path per line, relative to
`project-notes` and `/`-separated. The path is recorded when a cue is returned. State
files older than `wiki_toggle.PRUNE_AGE_SEC` are pruned. Every filesystem error is
swallowed: when the offer cannot be recorded, nothing is offered, so the hook can neither
break the tool call nor repeat an offer it cannot remember.
"""

from __future__ import annotations

import os
import re
import time
from pathlib import Path

from llmwiki.core import wiki_root_resolver, wiki_toggle

OFFER_DIRNAME = ".llmwiki.offer.d"
NOTES_DIRNAME = "project-notes"
OFFER_CATEGORIES = ("specs", "investigations")

_NOTE_PATH_RE = re.compile(
    r"(?:^|/)project-notes/(?:specs|investigations)/(?P<name>[^/]+\.md)$",
    re.IGNORECASE,
)

_CUE = (
    "[wiki-offer] You saved {rel} to this project's notes. At the end of "
    "your reply to the user, offer `/wiki-file` in one line (with `--last=<N>` when "
    "the work the note records spans more than the last exchange), so the "
    "conversation that produced it can be filed into the wiki as an article. "
    "Only the user can run it."
)


def check(data: dict) -> "str | None":
    """The `[wiki-offer]` cue for this PostToolUse input, or None."""
    try:
        return _check(data)
    except Exception:
        return None


def _check(data: dict) -> "str | None":
    if not isinstance(data, dict) or data.get("agent_id"):
        return None
    session_id = data.get("session_id")
    if not isinstance(session_id, str) or not _is_plain_name(session_id):
        return None
    tool_input = data.get("tool_input")
    file_path = tool_input.get("file_path") if isinstance(tool_input, dict) else None
    if not isinstance(file_path, str) or not file_path:
        return None
    if not _looks_like_offer_note(file_path):
        return None

    cwd = data.get("cwd") or os.getcwd()
    resolution = wiki_root_resolver.resolve(cwd=cwd, session_id=session_id)
    if resolution is None or resolution.scope != "pj":
        return None
    root = Path(resolution.root)
    if not wiki_toggle.is_on(root, session_id):
        return None

    rel = _relative_to_notes(Path(cwd), Path(file_path), root)
    if rel is None:
        return None
    if _already_offered(root, session_id, rel):
        return None
    if not _record(root, session_id, rel):
        return None
    return _CUE.format(rel=rel)


def _is_plain_name(value: str) -> bool:
    return bool(value) and value not in (".", "..") and Path(value).name == value \
        and "/" not in value and "\\" not in value


def _looks_like_offer_note(file_path: str) -> bool:
    m = _NOTE_PATH_RE.search(file_path.replace("\\", "/"))
    return m is not None and m.group("name").lower() != "index.md"


def _relative_to_notes(cwd: Path, note: Path, root: Path) -> "str | None":
    if not note.is_absolute():
        note = cwd / note
    note_parts = note.resolve().parts
    notes_parts = (root.resolve().parent / NOTES_DIRNAME).resolve().parts
    n = len(notes_parts)
    if len(note_parts) != n + 2:
        return None
    if [os.path.normcase(p) for p in note_parts[:n]] != \
            [os.path.normcase(p) for p in notes_parts]:
        return None
    category, name = note_parts[n], note_parts[n + 1]
    if category not in OFFER_CATEGORIES:
        return None
    if not name.lower().endswith(".md") or name.lower() == "index.md":
        return None
    return f"{category}/{name}"


def _state_file(root: Path, session_id: str) -> Path:
    return root / OFFER_DIRNAME / session_id


def _already_offered(root: Path, session_id: str, rel: str) -> bool:
    try:
        text = _state_file(root, session_id).read_text(encoding="utf-8")
    except FileNotFoundError:
        return False
    except (OSError, UnicodeError):
        return True
    return rel in text.splitlines()


def _record(root: Path, session_id: str, rel: str) -> bool:
    state = _state_file(root, session_id)
    try:
        state.parent.mkdir(parents=True, exist_ok=True)
        with state.open("a", encoding="utf-8", newline="\n") as f:
            f.write(rel + "\n")
    except OSError:
        return False
    _prune(root)
    return True


def _prune(root: Path, max_age_sec: int = wiki_toggle.PRUNE_AGE_SEC) -> None:
    try:
        now = time.time()
        for f in (root / OFFER_DIRNAME).iterdir():
            try:
                if f.is_file() and now - f.stat().st_mtime > max_age_sec:
                    f.unlink(missing_ok=True)
            except OSError:
                continue
    except OSError:
        return
