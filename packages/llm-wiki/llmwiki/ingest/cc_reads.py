"""Which wiki pages a Claude Code session looked at, exchange by exchange.

Reads one session's log (`<sid>.jsonl` plus `<sid>/subagents/agent-*.jsonl`) and lists,
per human exchange, the wiki `search` calls and the Reads of wiki pages that the
harness recorded. Nothing is written anywhere; the facts come from the log, not from
the model's own account.

Imports only the standard library, `llmwiki.core` and `llmwiki.ingest.cc_paths`: the
verb stays in the dep-free profile (no duckdb, no `llmwiki.write`).

Exchange start: the same rule as `cc_log_project._is_exchange_start` (main thread, user
role, not `isMeta`, not a compaction summary, non-empty text after the same boilerplate
strip, and `origin.kind == "human"` when the record has an `origin`, otherwise a text
that does not open with a not-typed-by-human marker). The rule is copied here because
that module imports duckdb; `tests/test_cc_reads.py` pins the two to the same answers.

What counts: a search call whose result is not an error and whose root operand is not
an absolute path of another wiki; a Read whose result is not an error and whose path is
a page (`wiki/**/*.md`, not `README.md`) of this wiki. Calls of the plugin's own agents
(`llm-wiki:*`), errored Reads and Reads of other protected files are listed but not
counted. Everything is judged from the log text alone; no file is opened.
"""

from __future__ import annotations

import json
import os
import posixpath
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple

from llmwiki.core import read_guard
from llmwiki.ingest import cc_paths

_SID = re.compile(r"[A-Za-z0-9_-]+")
_MSYS_DRIVE = re.compile(r"^/([A-Za-z])/")
_HEADER = re.compile(r"^(?:source|derived) (.+?)\r?$", re.MULTILINE)
_PROTECTED_DIRS = ("wiki", "raw", ".qmd")
_PROTECTED_FILES = ("index.md", "log.md")
_NOT_A_ROOT_CHARS = "$%~`"
_HEAD_WIDTH = 60
_PLUGIN_AGENT_PREFIX = "llm-wiki:"
_TASK_NOTIFICATION = "<task-notification>"
_NOT_TYPED_BY_HUMAN = (_TASK_NOTIFICATION, "[Request interrupted by user")

_RE_SYSTEM_REMINDER = re.compile(
    r"<system-reminder>.*?</system-reminder>", re.DOTALL)
_RE_LOCAL_COMMAND = re.compile(
    r"<(command-name|command-message|command-args|local-command-stdout"
    r"|local-command-stderr)>.*?</\1>", re.DOTALL)
_RE_WIKI_FILE_INVOCATION = re.compile(
    r"^[ \t]*/(?:llm-wiki:)?wiki-file(?:[ \t][^\n]*)?$", re.MULTILINE)
_RE_TASKFLOW_COMMENT = re.compile(
    r"<!--\s*taskflow guidelines[^>]*-->", re.IGNORECASE)
_RE_GUIDELINES_REMINDER_BLOCK = re.compile(
    r"\[taskflow guidelines reminder\].*?(?:\n\s*\n|\Z)", re.DOTALL)
_RE_PROGRESS_SESSION = re.compile(r"\[Progress Session\][^\n]*")
_MODE_TRAILER_KEYWORDS = (
    "Precedence:", "Follow Mode", "NEVER rule", "Include `[Mode",
    "role: ", "mode: ",
)
_MODE_HEADER_LINES = (
    r"Two response axes:[^\n]*",
    re.escape("Mode = HOW you process — rules, constraints, procedures."),
)
_RE_MODE_BLOCK = re.compile(
    r"^(?:" + "|".join(_MODE_HEADER_LINES) + r")\n"
    r"(?:[ \t]*\n|[ \t]*-[^\n]*\n|[ \t]*(?:"
    + "|".join(re.escape(k) for k in _MODE_TRAILER_KEYWORDS)
    + r")[^\n]*\n)*",
    re.MULTILINE,
)
_BOILERPLATE_PATTERNS = (
    _RE_SYSTEM_REMINDER,
    _RE_GUIDELINES_REMINDER_BLOCK,
    _RE_TASKFLOW_COMMENT,
    _RE_PROGRESS_SESSION,
    _RE_MODE_BLOCK,
    _RE_LOCAL_COMMAND,
    _RE_WIKI_FILE_INVOCATION,
)


class NoSessionLog(Exception):
    pass


class Item(NamedTuple):
    kind: str
    path: str
    operand: "str | None"
    query: "str | None"
    pages: tuple
    mark: str
    tag: str
    counted: bool
    main: bool


@dataclass
class Exchange:
    number: int
    ts: str
    head: str
    items: list = field(default_factory=list)


@dataclass
class Report:
    sid: str
    root: str
    exchanges: list
    before: list
    unassigned: list


def _strip_boilerplate(text: str) -> str:
    out = text
    for pat in _BOILERPLATE_PATTERNS:
        out = pat.sub("", out)
    out = re.sub(r"\n{3,}", "\n\n", out)
    return out.strip()


def _flag(value) -> bool:
    return value is True or (isinstance(value, str) and value.lower() == "true")


def _text_blocks(message) -> list:
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return [content]
    out = []
    if isinstance(content, list):
        for blk in content:
            if isinstance(blk, dict) and blk.get("type") == "text":
                text = blk.get("text")
                if isinstance(text, str):
                    out.append(text)
    return out


def projected_text(record: dict) -> str:
    parts = [t for t in _text_blocks(record.get("message")) if t.strip()]
    return _strip_boilerplate("\n".join(parts).strip())


def is_exchange_start(record: dict) -> bool:
    message = record.get("message")
    role = message.get("role") if isinstance(message, dict) else None
    if role != "user" or _flag(record.get("isSidechain")) or _flag(record.get("isMeta")):
        return False
    if _flag(record.get("isCompactSummary")):
        return False
    text = projected_text(record)
    if not text:
        return False
    origin = record.get("origin")
    kind = origin.get("kind") if isinstance(origin, dict) else None
    if kind is not None:
        return kind == "human"
    return not text.lstrip().startswith(_NOT_TYPED_BY_HUMAN)


def _split_drive(p: str):
    if len(p) >= 2 and p[1] == ":" and p[0].isalpha():
        return p[:2], p[2:]
    return "", p


def _is_abs(p: str) -> bool:
    return _split_drive(p)[1].startswith("/")


def _clean(path: str) -> str:
    p = path.replace("\\", "/")
    if os.name == "nt":
        m = _MSYS_DRIVE.match(p)
        if m:
            p = m.group(1).upper() + ":" + p[2:]
    return p


def _lexical(p: str) -> str:
    drive, rest = _split_drive(p)
    if drive:
        rest = "/" + rest.lstrip("/")
    return drive + posixpath.normpath(rest or "/")


def _normalize(path: str, base: "str | None") -> "str | None":
    p = _clean(path)
    if not _is_abs(p):
        if not base:
            return None
        b = _clean(base)
        if not _is_abs(b):
            return None
        p = b.rstrip("/") + "/" + p
    return _lexical(p)


def _fold(p: str) -> str:
    return p.lower() if os.name == "nt" else p


def _relative_to(path: str, root: str) -> "str | None":
    if path == root:
        return ""
    prefix = root.rstrip("/") + "/"
    if _fold(path[:len(prefix)]) == _fold(prefix):
        return path[len(prefix):]
    return None


def _is_protected(rel: str) -> bool:
    folded = _fold(rel)
    return folded.split("/", 1)[0] in _PROTECTED_DIRS or folded in _PROTECTED_FILES


def _is_page(rel: str) -> bool:
    low = rel.lower()
    return (low.startswith("wiki/") and low.endswith(".md")
            and posixpath.basename(low) != "readme.md")


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content
                         if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def _one_line(text: str) -> str:
    return text.replace("\r\n", " ").replace("\n", " ").replace("\r", " ")


def _search_operands(args: list):
    root = None
    query = None
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--q":
            query = args[i + 1] if i + 1 < len(args) else None
            i += 2
            continue
        if a.startswith("--q="):
            query = a[len("--q="):]
        elif a == "--k":
            i += 2
            continue
        elif a.startswith("--k="):
            pass
        elif root is None:
            root = a
        i += 1
    return root, query


class _Source(NamedTuple):
    path: Path
    main: bool
    agent: "str | None"
    agent_id: "str | None"

    @property
    def plugin_agent(self) -> bool:
        return bool(self.agent) and self.agent.startswith(_PLUGIN_AGENT_PREFIX)


def find_session_file(sid: str) -> "Path | None":
    if not _SID.fullmatch(sid):
        return None
    for root in cc_paths.cc_projects_roots():
        try:
            if not root.is_dir():
                continue
            matches = sorted(root.rglob(f"{sid}.jsonl"))
        except OSError:
            continue
        if matches:
            return matches[0]
    return None


def _read_records(path: Path):
    try:
        handle = open(path, encoding="utf-8", errors="replace")
    except OSError:
        return
    with handle:
        for line in handle:
            if '"user"' not in line and '"assistant"' not in line:
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict) and rec.get("type") in ("user", "assistant"):
                yield rec


def _blocks(rec: dict) -> list:
    message = rec.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def _agent_type(path: Path) -> "str | None":
    meta = path.with_name(path.name[:-len(".jsonl")] + ".meta.json")
    try:
        data = json.loads(meta.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    value = data.get("agentType") if isinstance(data, dict) else None
    return value if isinstance(value, str) and value else None


def _sources(main_file: Path, sid: str) -> list:
    out = [_Source(main_file, True, None, None)]
    sub_dir = main_file.parent / sid / "subagents"
    try:
        files = sorted(sub_dir.rglob("agent-*.jsonl")) if sub_dir.is_dir() else []
    except OSError:
        files = []
    for f in files:
        agent_id = f.name[len("agent-"):-len(".jsonl")]
        out.append(_Source(f, False, _agent_type(f), agent_id))
    return out


class _Call(NamedTuple):
    source: _Source
    tool: str
    tool_input: dict
    cwd: "str | None"
    slot: "int | None"
    result_prompt: "str | None"
    is_error: bool
    result: str


def _collect(sources: list):
    exchanges: list = []
    prompt_slot: dict = {}
    uses: dict = {}
    order: list = []
    results: dict = {}
    for src in sources:
        slot = None
        for rec in _read_records(src.path):
            if src.main and rec.get("type") == "user" and is_exchange_start(rec):
                text = projected_text(rec)
                exchanges.append((str(rec.get("timestamp") or ""),
                                  _one_line(text)[:_HEAD_WIDTH].strip()))
                slot = len(exchanges) - 1
            prompt = rec.get("promptId")
            if src.main and isinstance(prompt, str) and prompt:
                prompt_slot.setdefault(prompt, slot)
            for blk in _blocks(rec):
                kind = blk.get("type")
                ident = blk.get("id") if kind == "tool_use" else blk.get("tool_use_id")
                if not isinstance(ident, str) or not ident:
                    continue
                if kind == "tool_use" and ident not in uses:
                    tool_input = blk.get("input")
                    uses[ident] = (src, str(blk.get("name") or ""),
                                   tool_input if isinstance(tool_input, dict) else {},
                                   rec.get("cwd") if isinstance(rec.get("cwd"), str) else None,
                                   slot)
                    order.append(ident)
                elif kind == "tool_result" and ident not in results:
                    results[ident] = (
                        rec.get("promptId") if isinstance(rec.get("promptId"), str) else None,
                        _flag(blk.get("is_error")),
                        _result_text(blk.get("content")))
    calls = []
    for ident in order:
        if ident not in results:
            continue
        src, tool, tool_input, cwd, slot = uses[ident]
        prompt, is_error, text = results[ident]
        calls.append(_Call(src, tool, tool_input, cwd, slot, prompt, is_error, text))
    return exchanges, prompt_slot, calls


def _tag(src: _Source) -> str:
    if src.main:
        return ""
    if src.plugin_agent:
        return f"[{src.agent}]"
    return f"[subagent {src.agent or src.agent_id}]"


def _search_item(call: _Call, root: str) -> "Item | None":
    command = call.tool_input.get("command")
    if call.tool not in ("Bash", "PowerShell") or not isinstance(command, str):
        return None
    if call.is_error:
        return None
    try:
        invocations = read_guard.llmwiki_invocations(call.tool, command)
    except ValueError:
        return None
    for entry, verb, args in invocations:
        if entry != "llmwiki" or verb != "search":
            continue
        operand, query = _search_operands(args)
        if operand is None:
            continue
        shown = operand
        literal = not any(ch in operand for ch in _NOT_A_ROOT_CHARS)
        if literal and _is_abs(_clean(operand)):
            if _fold(_normalize(operand, None) or "") != _fold(root):
                continue
            shown = None
        pages = tuple(m.group(1) for m in _HEADER.finditer(call.result))
        return Item("search", "", shown, query, pages, "", _tag(call.source),
                    not call.source.plugin_agent, call.source.main)
    return None


def _read_item(call: _Call, root: str) -> "Item | None":
    path = call.tool_input.get("file_path")
    if call.tool != "Read" or not isinstance(path, str) or not path:
        return None
    full = _normalize(path, call.cwd)
    rel = _relative_to(full, root) if full else None
    if not rel or not _is_protected(rel):
        return None
    if call.is_error:
        mark = "(error)"
    elif not _is_page(rel):
        mark = "(not a page)"
    else:
        mark = ""
    return Item("read", rel, None, None, (), mark, _tag(call.source),
                not mark and not call.source.plugin_agent, call.source.main)


def analyze(root: str, sid: str, last: "int | None" = None) -> Report:
    session = find_session_file(sid)
    if session is None:
        raise NoSessionLog(sid)
    norm_root = _normalize(os.path.abspath(root), None) or root
    starts, prompt_slot, calls = _collect(_sources(session, sid))
    exchanges = [Exchange(i + 1, ts, head) for i, (ts, head) in enumerate(starts)]
    before: list = []
    unassigned: list = []
    for call in calls:
        item = _search_item(call, norm_root) or _read_item(call, norm_root)
        if item is None:
            continue
        if call.source.main:
            slot = call.slot
        elif call.result_prompt in prompt_slot:
            slot = prompt_slot[call.result_prompt]
        else:
            unassigned.append(item)
            continue
        (before if slot is None else exchanges[slot].items).append(item)
    if last is not None:
        exchanges = exchanges[-last:]
        before = []
    return Report(sid, root.replace("\\", "/"), exchanges, before, unassigned)


def _line(item: Item) -> str:
    parts = [f"  {item.kind:<6}"]
    if item.kind == "search":
        if item.operand is not None:
            parts.append(f'"{item.operand}"')
        if item.query is not None:
            parts.append(f'--q "{_one_line(item.query)}"')
        n = len(item.pages)
        found = f"-> {n} {'page' if n == 1 else 'pages'}"
        parts.append(found + (": " + ", ".join(item.pages) if n else ""))
    else:
        parts.append(item.path)
        if item.mark:
            parts.append(item.mark)
    if item.tag:
        parts.append(item.tag)
    return "  ".join(parts)


def counted_items(report: Report) -> list:
    out = list(report.before) + list(report.unassigned)
    for ex in report.exchanges:
        out.extend(ex.items)
    return [i for i in out if i.counted]


def render(report: Report) -> str:
    lines = [f"session {report.sid}  wiki {report.root}"]
    if report.before:
        lines.append("before the first exchange")
        lines.extend(_line(i) for i in report.before)
    referenced = 0
    for ex in report.exchanges:
        lines.append(f'exchange {ex.number}  {ex.ts}  "{ex.head}"')
        if ex.items:
            lines.extend(_line(i) for i in ex.items)
        else:
            lines.append("  (no wiki reference)")
        if any(i.counted for i in ex.items):
            referenced += 1
    if report.unassigned:
        lines.append("exchange not determined")
        lines.extend(_line(i) for i in report.unassigned)
    counted = counted_items(report)
    searches = sum(1 for i in counted if i.kind == "search")
    pages = len({i.path for i in counted if i.kind == "read"})
    lines.append(
        f"summary: {referenced} of {len(report.exchanges)} exchanges referenced the wiki "
        f"(search {searches}, pages read {pages})")
    return "\n".join(lines)
