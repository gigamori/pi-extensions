"""history — the dated lines of a wiki page that an update must keep (stdlib only).

A bullet line that starts with a date records something that happened in the
subject on that date:

    - 2026-04-01: A was merged

An update rewrites a page's present-tense statements and adds new dated lines, but
keeps every dated line the page already has. `apply-finish` and `ingest-apply` call
`carry_pages` before they write: a dated line of an existing page that is missing
from the text that would replace it is added back at the end of that text, under the
heading `## Earlier dated lines`, and the write goes ahead. It is never rejected for
that.

I/O contract:
    dated_lines(text) -> list[str]
      text : the full text of one page (frontmatter and fenced code are skipped).
      out  : each line that starts with `- YYYY-MM-DD` (bullet `-`, `*` or `+`,
             optional indent; any character but a digit may follow the date),
             in page order, with surrounding whitespace removed
             and every run of whitespace collapsed to one space.
    dropped(old, new) -> list[tuple[int, str]]
      out  : (1-based line number in `old`, normalized line) for each dated line of
             `old` that `new` does not hold. Repeats count: a line that appears
             twice in `old` needs two copies in `new`.
    carry_forward(old, new) -> tuple[str, int]
      out  : `(new, 0)` when `dropped(old, new)` is empty. Otherwise `new` followed by,
             in this order: a line break when `new` is not empty and does not end
             with one; a closing line for a fence `new` leaves open (same character
             and length); a blank line (when `new` is not empty), the heading
             `## Earlier dated lines` and a blank line, unless the last heading outside
             fences and frontmatter already is that heading (trailing whitespace of
             its line is ignored; an indent, another level or a tab instead of the
             space after `##` make it another heading); each dropped
             line, normalized, in the order of `old`. The line break is the first one
             in `new` (CRLF or LF), LF when there is none. The count is the number of
             lines added. `dropped(old, text)` is empty for the returned `text`, and
             `carry_forward(old, text)` is `(text, 0)`.
    carry_pages(wiki_root, entries) -> tuple[list[dict], list[str]]
      entries: list of {rel_path, content, ...}, one per page about to be written.
             Only an existing `.md` file under `<wiki_root>/wiki/` is compared; any
             other target is the write gate's to judge and is never read here. Each
             entry is compared with the file on disk on its own.
      out  : the entries, with `content` replaced where lines were added (the input is
             not modified), and one `CARRIED history <rel_path> <n> of <m>` line for
             each page that got lines, in entry order (n lines added, m dated lines
             of the old page, `/` in rel_path).
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path

_DATED_RE = re.compile(r"^[ \t]*[-*+][ \t]+\d{4}-\d{2}-\d{2}(?!\d)")
_FENCE_OPEN_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})(.*)$")
_HEADING_RE = re.compile(r"^#{1,6}[ \t]")
_CARRY_HEADING = "## Earlier dated lines"


def _body_start(lines: "list[str]") -> int:
    if lines and lines[0].strip() == "---":
        for j in range(1, len(lines)):
            if lines[j].strip() == "---":
                return j + 1
    return 0


def _walk(text: str) -> "tuple[list[tuple[int, str]], tuple[str, int] | None, str | None]":
    lines = re.split(r"\r\n|\n|\r", text.lstrip("\ufeff"))
    found: "list[tuple[int, str]]" = []
    fence = None
    heading = None
    for j in range(_body_start(lines), len(lines)):
        raw = lines[j]
        if fence is not None:
            closer = _FENCE_OPEN_RE.match(raw)
            if (closer and closer.group(1)[0] == fence[0]
                    and len(closer.group(1)) >= fence[1]
                    and closer.group(2).strip() == ""):
                fence = None
            continue
        opener = _FENCE_OPEN_RE.match(raw)
        if opener and not (opener.group(1)[0] == "`" and "`" in opener.group(2)):
            fence = (opener.group(1)[0], len(opener.group(1)))
            continue
        if _DATED_RE.match(raw):
            found.append((j + 1, " ".join(raw.split())))
        elif _HEADING_RE.match(raw):
            heading = raw.rstrip()
    return found, fence, heading


def _scan(text: str) -> "list[tuple[int, str]]":
    return _walk(text)[0]


def dated_lines(text: str) -> "list[str]":
    return [line for _, line in _scan(text)]


def dropped(old: str, new: str) -> "list[tuple[int, str]]":
    remaining = Counter(dated_lines(new))
    lost: "list[tuple[int, str]]" = []
    for number, line in _scan(old):
        if remaining[line] > 0:
            remaining[line] -= 1
        else:
            lost.append((number, line))
    return lost


def _existing_page(wiki_root: "str | Path", rel_path: str) -> "str | None":
    root = Path(wiki_root)
    try:
        path = (root / rel_path).resolve()
        if (not path.is_relative_to((root / "wiki").resolve())
                or path.suffix != ".md" or not path.is_file()):
            return None
        return path.read_text(encoding="utf-8", errors="replace")
    except (OSError, ValueError):
        return None


def carry_forward(old: str, new: str) -> "tuple[str, int]":
    lost = dropped(old, new)
    if not lost:
        return new, 0
    _, fence, heading = _walk(new)
    found = re.search(r"\r?\n", new)
    eol = found.group() if found else "\n"
    parts = [new]
    if new and not new.endswith("\n"):
        parts.append(eol)
    if fence is not None:
        parts.append(fence[0] * fence[1] + eol)
    if heading != _CARRY_HEADING:
        if new:
            parts.append(eol)
        parts.append(_CARRY_HEADING + eol + eol)
    parts.extend(line + eol for _, line in lost)
    return "".join(parts), len(lost)


def carry_pages(wiki_root: "str | Path", entries) -> "tuple[list[dict], list[str]]":
    carried: "list[dict]" = []
    notes: "list[str]" = []
    for entry in entries:
        rel_path, text = entry.get("rel_path"), entry.get("content")
        if not (isinstance(rel_path, str) and isinstance(text, str)):
            carried.append(entry)
            continue
        rel_path = rel_path.replace("\\", "/")
        old = _existing_page(wiki_root, rel_path)
        if old is None:
            carried.append(entry)
            continue
        result, added = carry_forward(old, text)
        if not added:
            carried.append(entry)
            continue
        carried.append({**entry, "content": result})
        notes.append(f"CARRIED history {rel_path} {added} of {len(_scan(old))}")
    return carried, notes
