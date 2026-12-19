# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Read-path guard: decide whether a Grep / Bash / PowerShell tool call is a text
search over the CONTENT of an LLM wiki, and build the denial text that points the
caller at the wiki's `search` verb.

Pure judgement, no I/O beyond `os.path.exists` / marker lookups. The PreToolUse hook
(`hooks/wiki_read_guard.py`) turns a `Denial` into a deny decision and turns any
exception from `check` into an allow (fail-open); `check` itself never swallows an
unparsable command, so a caller can tell "allowed by the rules" from "allowed because
the command could not be parsed".

Wiki root of a path = the nearest ancestor (the path itself included) holding a valid
`.llmwiki` marker. No resolver, no session id: every marked wiki is protected, active
or not, on or off.

Protected area of a wiki root R = R itself (as a search start), `wiki/`, `raw/`,
`.qmd/`, `index.md`, `log.md`. Nothing else under R (`SCHEMA.md`, dotfiles, other
directories) is protected.

Grep tool: the start (`path`, else the cwd) and the fixed part of a non-negated `glob`
are the candidates. Bash / PowerShell: a command is judged only when a search command
(grep family, rg, findstr, Select-String / sls, `git grep`) stands in command position;
its candidates are its own operands, the operands and input redirections of the
commands upstream in the same pipeline (the `find` that launches an `-exec` search
counts as upstream), and, for a recursive search that names no existing path and heads
its pipeline, the effective working directory. Only existing paths count.
"""
from __future__ import annotations

import os
import posixpath
import re
from dataclasses import dataclass

from llmwiki.core import marker

TAG = "[llm-wiki:read-guard]"

_BASH, _PS, _CMD = "bash", "ps", "cmd"

_PROTECTED_DIRS = ("wiki", "raw", ".qmd")
_PROTECTED_FILES = ("index.md", "log.md")
_META = "*?[{"
_MAX_DEPTH = 8

_PREFILTER = re.compile(
    r"(?i)(?<![A-Za-z0-9_-])(?:grep|egrep|fgrep|rg|findstr|select-string|sls)"
    r"(?:\.exe)?(?![A-Za-z0-9_-])")
_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_MSYS_DRIVE = re.compile(r"^/([A-Za-z])/")
_FINDSTR_OPT = re.compile(r"^/[A-Za-z](?::.*)?$")

_GREP_NAMES = ("grep", "egrep", "fgrep")
_SEARCH_NAMES = _GREP_NAMES + ("rg", "findstr", "select-string", "sls")
_CD_NAMES = ("cd", "chdir", "pushd", "set-location", "sl", "push-location")
_POP_NAMES = ("popd", "pop-location")
_BASH_SHELLS = ("bash", "sh", "zsh", "dash", "ksh")
_PS_SHELLS = ("powershell", "pwsh")
_FIND_EXEC = ("-exec", "-execdir", "-ok", "-okdir")
_LLMWIKI_SUFFIXES = ("bin/llmwiki", "bin/llmwiki-ingest", "bin/llmwiki-view")
_RESERVED = ("if", "then", "elif", "else", "while", "until", "do", "!", "{")
_VALUED_EXCLUDES = ("--exclude", "--exclude-dir", "--exclude-from", "--ignore-file")
_GIT_VALUED_GLOBALS = ("--git-dir", "--work-tree", "--namespace", "--exec-path")

_WRAPPERS = {
    "env": {"-u", "-C", "-S"},
    "command": set(),
    "exec": {"-a"},
    "sudo": {"-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t"},
    "nohup": set(),
    "time": {"-f", "-o"},
    "nice": {"-n"},
    "timeout": {"-k", "-s"},
    "xargs": {"-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "-R", "-S", "-J"},
    "builtin": set(),
}


@dataclass(frozen=True)
class Denial:
    root: str
    at_root: bool


def _clean(path: str) -> str:
    p = path.replace("\\", "/")
    if os.name == "nt":
        m = _MSYS_DRIVE.match(p)
        if m:
            p = m.group(1).upper() + ":" + p[2:]
    return p


def _is_unc(word: str) -> bool:
    return word.startswith(("//", "\\\\"))


def _split_drive(p: str):
    if len(p) >= 2 and p[1] == ":" and p[0].isalpha():
        return p[:2], p[2:]
    return "", p


def _is_abs(p: str) -> bool:
    return _split_drive(p)[1].startswith("/")


def _lexical(p: str) -> str:
    drive, rest = _split_drive(p)
    if drive:
        rest = "/" + rest.lstrip("/")
    return drive + posixpath.normpath(rest or "/")


def _abs_base(cwd) -> str:
    p = _clean(cwd if isinstance(cwd, str) and cwd else os.getcwd())
    if not _is_abs(p):
        p = _clean(os.path.abspath(p))
    return _lexical(p)


def _normalize(path: str, base: str) -> str:
    p = _clean(path)
    if not _is_abs(p):
        p = base.rstrip("/") + "/" + p
    return _lexical(p)


def _key(p: str) -> str:
    return os.path.normcase(p).replace("\\", "/")


def _parent(p: str) -> str:
    drive, rest = _split_drive(p)
    if rest in ("", "/"):
        return p
    return drive + (posixpath.dirname(rest) or "/")


def _wiki_root_of(path: str):
    cur = path
    while True:
        if marker.detect(cur) is not None:
            return cur
        up = _parent(cur)
        if up == cur:
            return None
        cur = up


def _protection(path: str):
    root = _wiki_root_of(path)
    if root is None:
        return None
    rk, pk = _key(root), _key(path)
    if pk == rk:
        return root, True
    rel = pk[len(rk.rstrip("/")) + 1:]
    if rel.split("/", 1)[0] in _PROTECTED_DIRS or rel in _PROTECTED_FILES:
        return root, False
    return None


def _denial_for(paths) -> "Denial | None":
    first = None
    at_root = True
    for p in paths:
        hit = _protection(p)
        if hit is None:
            continue
        root, is_root = hit
        if first is None:
            first = root
        if _key(root) != _key(first):
            continue
        at_root = at_root and is_root
    if first is None:
        return None
    return Denial(root=first, at_root=at_root)


def _fixed_prefix(word: str) -> str:
    cut = min((word.find(c) for c in _META if c in word), default=-1)
    if cut < 0:
        return word
    head = word[:cut]
    sep = max(head.rfind("/"), head.rfind("\\"))
    return head[:sep + 1] if sep >= 0 else ""


def _exists(path: str) -> bool:
    try:
        return os.path.exists(path)
    except (OSError, ValueError):
        return False


def _existing_paths(words, cwd) -> list:
    out = []
    for word in words:
        if not word or _is_unc(word):
            continue
        fixed = _fixed_prefix(word)
        if not fixed:
            continue
        if not _is_abs(_clean(fixed)):
            if cwd is None:
                continue
            resolved = _normalize(fixed, cwd)
        else:
            resolved = _normalize(fixed, cwd or "/")
        if _exists(resolved):
            out.append(resolved)
    return out


def _check_grep(tool_input: dict, cwd):
    base = _abs_base(cwd)
    path = tool_input.get("path")
    origin = _normalize(path, base) if isinstance(path, str) and path else base
    candidates = [origin]
    glob = tool_input.get("glob")
    if isinstance(glob, str) and glob and not glob.startswith("!"):
        fixed = _fixed_prefix(glob)
        if fixed:
            candidates.append(_normalize(fixed, origin))
    return _denial_for(candidates)


class _Cmd:
    __slots__ = ("words", "stdin", "pipe", "nested")

    def __init__(self, pipe: int):
        self.words: list = []
        self.stdin: list = []
        self.pipe = pipe
        self.nested: list = []


def _paren_end(text: str, i: int, shell: str) -> int:
    depth = 1
    n = len(text)
    escape = "\\" if shell == _BASH else ("`" if shell == _PS else None)
    while i < n:
        c = text[i]
        if escape and c == escape:
            i += 2
            continue
        if c == "'" and shell != _CMD:
            j = text.find("'", i + 1)
            if j < 0:
                raise ValueError("unterminated quote in command substitution")
            i = j + 1
            continue
        if c == '"':
            j = i + 1
            while j < n:
                if escape and text[j] == escape:
                    j += 2
                    continue
                if text[j] == '"':
                    break
                j += 1
            else:
                raise ValueError("unterminated quote in command substitution")
            i = j + 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise ValueError("unterminated command substitution")


def _skip_heredocs(text: str, i: int, pending: list) -> int:
    n = len(text)
    for delim, strip in pending:
        while i < n:
            j = text.find("\n", i)
            end = n if j < 0 else j
            line = text[i:end].rstrip("\r")
            i = n if j < 0 else j + 1
            if (line.lstrip("\t") if strip else line) == delim:
                break
    return i


def _tokenize(text: str, shell: str) -> list:
    n = len(text)
    i = 0
    cmds: list = []
    pipe = 0
    cur = _Cmd(pipe)
    buf: list = []
    has_word = False
    quoted = False
    expect = None
    strip_tabs = False
    after_pipe = False
    pending: list = []

    def end_word():
        nonlocal buf, has_word, quoted, expect
        if not has_word:
            return
        word = "".join(buf)
        buf, has_word, quoted = [], False, False
        mode, expect = expect, None
        if mode == "heredoc":
            pending.append((word, strip_tabs))
        elif mode == "redir_in":
            cur.stdin.append(word)
        elif mode in ("herestring", "redir_out"):
            pass
        else:
            cur.words.append(word)

    def end_cmd(same_pipe: bool = False):
        nonlocal cur, pipe
        end_word()
        if cur.words or cur.stdin or cur.nested:
            cmds.append(cur)
        if not same_pipe:
            pipe += 1
        cur = _Cmd(pipe)

    def substitution(start: int, shell_kind: str) -> int:
        end = _paren_end(text, start, shell_kind)
        cur.nested.append((shell_kind, text[start:end]))
        return end + 1

    while i < n:
        c = text[i]
        if c == "\n":
            if after_pipe and not has_word and not cur.words:
                i += 1
                continue
            end_cmd()
            i += 1
            if pending and shell == _BASH:
                i = _skip_heredocs(text, i, pending)
                pending.clear()
            continue
        if c in " \t\r":
            end_word()
            i += 1
            continue
        if c == "#" and not has_word and shell != _CMD:
            while i < n and text[i] != "\n":
                i += 1
            continue
        if c == "|":
            end_word()
            if text.startswith("||", i):
                end_cmd()
                i += 2
                after_pipe = False
            else:
                end_cmd(same_pipe=True)
                i += 1
                if shell == _BASH and i < n and text[i] == "&":
                    i += 1
                after_pipe = True
            continue
        after_pipe = False
        if c == ";":
            end_cmd()
            i += 1
            continue
        if c == "&":
            end_word()
            if shell == _BASH and text.startswith("&>", i):
                i += 2
                if i < n and text[i] == ">":
                    i += 1
                expect = "redir_out"
            elif text.startswith("&&", i):
                end_cmd()
                i += 2
            else:
                end_cmd()
                i += 1
            continue
        if c in "()" or (shell == _PS and c in "{}"):
            end_cmd()
            i += 1
            continue
        if c in "<>" and (c == ">" or shell != _PS):
            if has_word and not quoted and (
                    all(ch.isdigit() for ch in buf) or (shell == _PS and buf == ["*"])):
                buf, has_word = [], False
            else:
                end_word()
            if text.startswith(c + "(", i) and shell == _BASH:
                i = substitution(i + 2, _BASH)
                continue
            if c == "<":
                if shell == _BASH and text.startswith("<<<", i):
                    i += 3
                    expect = "herestring"
                elif shell == _BASH and text.startswith("<<", i):
                    i += 2
                    strip_tabs = i < n and text[i] == "-"
                    if strip_tabs:
                        i += 1
                    expect = "heredoc"
                elif text.startswith("<&", i):
                    i += 2
                    expect = "redir_out"
                else:
                    i += 1
                    expect = "redir_in"
            else:
                i += 1
                while i < n and text[i] in ">|":
                    i += 1
                if i < n and text[i] == "&":
                    i += 1
                expect = "redir_out"
            continue
        if shell == _PS and c == "@" and not has_word and i + 1 < n and text[i + 1] in "'\"":
            q = text[i + 1]
            j = i + 2
            while j < n and text[j] in " \t\r":
                j += 1
            if j < n and text[j] == "\n":
                close = text.find("\n" + q + "@", j)
                if close < 0:
                    raise ValueError("unterminated here-string")
                i = close + 3
                has_word = quoted = True
                continue
        if shell == _BASH and c == "\\":
            if i + 1 >= n:
                buf.append(c)
                has_word = True
                i += 1
            elif text[i + 1] == "\n":
                i += 2
            else:
                buf.append(text[i + 1])
                has_word = quoted = True
                i += 2
            continue
        if shell == _PS and c == "`":
            if i + 1 >= n:
                i += 1
            elif text[i + 1] == "\n":
                i += 2
            else:
                buf.append(text[i + 1])
                has_word = quoted = True
                i += 2
            continue
        if shell == _CMD and c == "^":
            if i + 1 < n:
                buf.append(text[i + 1])
                has_word = quoted = True
            i += 2
            continue
        if c == "'" and shell != _CMD:
            j = i + 1
            while True:
                k = text.find("'", j)
                if k < 0:
                    raise ValueError("unterminated single quote")
                if shell == _PS and text.startswith("''", k):
                    buf.append(text[j:k + 1])
                    j = k + 2
                    continue
                buf.append(text[j:k])
                i = k + 1
                break
            has_word = quoted = True
            continue
        if c == '"':
            has_word = quoted = True
            i += 1
            while True:
                if i >= n:
                    raise ValueError("unterminated double quote")
                d = text[i]
                if d == '"':
                    if shell == _PS and text.startswith('""', i):
                        buf.append('"')
                        i += 2
                        continue
                    i += 1
                    break
                if shell == _BASH and d == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    if nxt in '$`"\\':
                        buf.append(nxt)
                        i += 2
                        continue
                    if nxt == "\n":
                        i += 2
                        continue
                    buf.append(d)
                    i += 1
                    continue
                if shell == _PS and d == "`" and i + 1 < n:
                    buf.append(text[i + 1])
                    i += 2
                    continue
                if d == "$" and text.startswith("$(", i) and shell != _CMD:
                    i = substitution(i + 2, shell)
                    continue
                if d == "`" and shell == _BASH:
                    j = i + 1
                    while j < n and text[j] != "`":
                        j += 2 if text[j] == "\\" else 1
                    if j >= n:
                        raise ValueError("unterminated backtick substitution")
                    cur.nested.append((_BASH, text[i + 1:j]))
                    i = j + 1
                    continue
                buf.append(d)
                i += 1
            continue
        if c == "$" and shell != _CMD:
            if text.startswith("$(", i):
                i = substitution(i + 2, shell)
                continue
            if shell == _BASH and text.startswith("${", i):
                depth, j = 1, i + 2
                while j < n and depth:
                    depth += (text[j] == "{") - (text[j] == "}")
                    j += 1
                buf.append(text[i:j])
                has_word = True
                i = j
                continue
        if c == "`" and shell == _BASH:
            j = i + 1
            while j < n and text[j] != "`":
                j += 2 if text[j] == "\\" else 1
            if j >= n:
                raise ValueError("unterminated backtick substitution")
            cur.nested.append((_BASH, text[i + 1:j]))
            i = j + 1
            continue
        buf.append(c)
        has_word = True
        i += 1
    end_cmd()
    return cmds


def _base(word: str) -> str:
    name = word.replace("\\", "/").rsplit("/", 1)[-1].lower()
    return name[:-4] if name.endswith(".exe") else name


def _command_start(words: list) -> int:
    i, n = 0, len(words)
    while i < n:
        w = words[i]
        if _ASSIGN.match(w) or w in _RESERVED:
            i += 1
            continue
        b = _base(w)
        if b in _WRAPPERS:
            valued = _WRAPPERS[b]
            i += 1
            while i < n and words[i].startswith("-") and words[i] != "-":
                opt = words[i]
                i += 1
                if opt in valued and i < n:
                    i += 1
            if b == "timeout" and i < n:
                i += 1
            continue
        return i
    return n


def _ends_with_llmwiki(word: str) -> bool:
    return word.replace("\\", "/").lower().endswith(_LLMWIKI_SUFFIXES)


def _is_llmwiki(words: list, ci: int) -> bool:
    if _ends_with_llmwiki(words[ci]):
        return True
    return _base(words[ci]) == "uv" and any(_ends_with_llmwiki(w) for w in words[ci + 1:])


def _filter_words(base: str, rest: list) -> list:
    out = []
    i = 0
    while i < len(rest):
        w = rest[i]
        i += 1
        if not w:
            continue
        if w.startswith("--"):
            name, eq, val = w.partition("=")
            lname = name.lower()
            if lname in _VALUED_EXCLUDES:
                if not eq and i < len(rest):
                    i += 1
                continue
            if lname in ("--glob", "--iglob"):
                if eq:
                    v = val
                else:
                    v = rest[i] if i < len(rest) else ""
                    i += 1
                if v and not v.startswith("!"):
                    out.append(v)
                continue
            if eq and val:
                out.append(val)
            continue
        if w.startswith("-") and len(w) > 1:
            if w == "-g":
                v = rest[i] if i < len(rest) else ""
                i += 1
                if v and not v.startswith("!"):
                    out.append(v)
            elif w.lower() == "-exclude":
                i += 1
            continue
        if base == "findstr" and _FINDSTR_OPT.match(w):
            continue
        out.append(w)
    return out


def _grep_recursive(rest: list) -> bool:
    for idx, w in enumerate(rest):
        if w in ("--recursive", "--dereference-recursive", "--directories=recurse"):
            return True
        if w == "-d" and idx + 1 < len(rest) and rest[idx + 1] == "recurse":
            return True
        if re.fullmatch(r"-[A-Za-z0-9]+", w) and set(w[1:]) & {"r", "R"}:
            return True
    return False


def _search_spec(base: str, rest: list):
    if base in _GREP_NAMES:
        return rest, _grep_recursive(rest)
    if base == "rg":
        return rest, True
    if base == "findstr":
        return rest, any(w.lower() == "/s" for w in rest)
    if base in ("select-string", "sls"):
        return rest, False
    return None


def _git_parse(rest: list):
    i = 0
    directory = None
    while i < len(rest):
        w = rest[i]
        if w == "-C" and i + 1 < len(rest):
            directory = rest[i + 1]
            i += 2
        elif w == "-c" and i + 1 < len(rest):
            i += 2
        elif w in _GIT_VALUED_GLOBALS and i + 1 < len(rest):
            i += 2
        elif w.startswith("-"):
            i += 1
        else:
            break
    return directory, i


def _find_starts(rest: list) -> list:
    i = 0
    while i < len(rest) and rest[i] in ("-H", "-L", "-P"):
        i += 1
    starts = []
    while i < len(rest) and not rest[i].startswith(("-", "(", "!")):
        starts.append(rest[i])
        i += 1
    return starts


def _find_execs(rest: list) -> list:
    out = []
    for idx, w in enumerate(rest):
        if w in _FIND_EXEC:
            sub = []
            for x in rest[idx + 1:]:
                if x in (";", "+"):
                    break
                sub.append(x)
            out.append(sub)
    return out


def _nested_from_words(base: str, rest: list) -> list:
    if base in _BASH_SHELLS:
        for idx, w in enumerate(rest):
            if re.fullmatch(r"-[A-Za-z]*c[A-Za-z]*", w) and idx + 1 < len(rest):
                return [(_BASH, rest[idx + 1])]
    elif base in _PS_SHELLS:
        for idx, w in enumerate(rest):
            lw = w.lower()
            if len(lw) >= 2 and lw.startswith("-c") and "-command".startswith(lw):
                return [(_PS, " ".join(rest[idx + 1:]))]
    elif base == "cmd":
        for idx, w in enumerate(rest):
            if w.startswith("/") and w.lstrip("/").lower() in ("c", "k"):
                return [(_CMD, " ".join(rest[idx + 1:]))]
    return []


def _cd_target(rest: list, cwd):
    for w in rest:
        if w == "-":
            return None
        if w.startswith("-") or w.lower() == "/d":
            continue
        if any(ch in w for ch in "$%~") or _is_unc(w):
            return None
        if cwd is None and not _is_abs(_clean(w)):
            return None
        return _normalize(w, cwd or "/")
    return None


def _judge(args: list, recursive: bool, base: str, stdin: list, cwd,
           upstream: list, head: bool):
    own = _existing_paths(_filter_words(base, args), cwd)
    candidates = own + _existing_paths(stdin, cwd) + upstream
    if recursive and head and not candidates and cwd is not None:
        candidates = [cwd]
    return _denial_for(candidates)


def _analyze(text: str, shell: str, cwd0, depth: int):
    if depth > _MAX_DEPTH:
        return None
    cwd = cwd0
    pipelines: dict = {}
    for cmd in _tokenize(text, shell):
        for kind, inner in cmd.nested:
            found = _analyze(inner, kind, cwd, depth + 1)
            if found:
                return found
        upstream_list = pipelines.setdefault(cmd.pipe, [])
        upstream = [p for paths in upstream_list for p in paths]
        head = not upstream_list
        paths: list = []
        words = cmd.words
        ci = _command_start(words)
        if ci < len(words):
            base = _base(words[ci])
            rest = words[ci + 1:]
            for kind, inner in _nested_from_words(base, rest):
                found = _analyze(inner, kind, cwd, depth + 1)
                if found:
                    return found
            eff = cwd
            if base == "git":
                directory, sub_at = _git_parse(rest)
                if directory is not None:
                    eff = _normalize(directory, cwd) if not _is_unc(directory) and (
                        cwd is not None or _is_abs(_clean(directory))) else None
                sub = rest[sub_at] if sub_at < len(rest) else ""
                after = rest[sub_at + 1:]
                if sub == "grep":
                    found = _judge(after, True, "git", cmd.stdin, eff, upstream, head)
                    if found:
                        return found
                paths = _existing_paths(_filter_words("git", after), eff)
            elif _is_llmwiki(words, ci):
                paths = []
            elif base == "find":
                paths = _existing_paths(_find_starts(rest), eff)
                for sub_words in _find_execs(rest):
                    si = _command_start(sub_words)
                    if si >= len(sub_words):
                        continue
                    sbase = _base(sub_words[si])
                    spec = _search_spec(sbase, sub_words[si + 1:])
                    if spec:
                        found = _judge(spec[0], spec[1], sbase, [], eff,
                                       upstream + paths, head)
                        if found:
                            return found
            else:
                spec = _search_spec(base, rest)
                if spec:
                    found = _judge(spec[0], spec[1], base, cmd.stdin, eff, upstream, head)
                    if found:
                        return found
                paths = (_existing_paths(_filter_words(base, rest), eff)
                         + _existing_paths(cmd.stdin, eff))
            if base in _CD_NAMES:
                cwd = _cd_target(rest, cwd)
            elif base in _POP_NAMES:
                cwd = None
        upstream_list.append(paths)
    return None


def _llmwiki_call(words: list, ci: int):
    if _ends_with_llmwiki(words[ci]):
        at = ci
    elif _base(words[ci]) == "uv":
        at = next((i for i in range(ci + 1, len(words))
                   if _ends_with_llmwiki(words[i])), None)
        if at is None:
            return None
    else:
        return None
    entry = words[at].replace("\\", "/").lower().rsplit("/", 1)[-1]
    after = words[at + 1:]
    return entry, (after[0] if after else ""), after[1:]


def _collect_llmwiki(text: str, shell: str, depth: int, out: list) -> None:
    if depth > _MAX_DEPTH:
        return
    for cmd in _tokenize(text, shell):
        for kind, inner in cmd.nested:
            _collect_llmwiki(inner, kind, depth + 1, out)
        words = cmd.words
        ci = _command_start(words)
        if ci >= len(words):
            continue
        for kind, inner in _nested_from_words(_base(words[ci]), words[ci + 1:]):
            _collect_llmwiki(inner, kind, depth + 1, out)
        found = _llmwiki_call(words, ci)
        if found is not None:
            out.append(found)


def llmwiki_invocations(tool_name: str, command: str) -> list:
    """The llmwiki invocations in a Bash / PowerShell command, as (entry, verb, args).

    `entry` is the file name of the bin entrypoint (`llmwiki`, `llmwiki-ingest`,
    `llmwiki-view`), `verb` the word right after it ("" when there is none), `args`
    the words after the verb. Commands inside `$()`, backticks and `bash -c` strings
    are included. Raises ValueError on a command the tokenizer cannot parse.
    """
    if tool_name not in ("Bash", "PowerShell") or not isinstance(command, str):
        return []
    if "llmwiki" not in command.lower():
        return []
    out: list = []
    _collect_llmwiki(command, _BASH if tool_name == "Bash" else _PS, 0, out)
    return out


def check(tool_name: str, tool_input: dict, cwd: str) -> "Denial | None":
    tool_input = tool_input if isinstance(tool_input, dict) else {}
    if tool_name == "Grep":
        return _check_grep(tool_input, cwd)
    if tool_name in ("Bash", "PowerShell"):
        command = tool_input.get("command")
        if not isinstance(command, str) or not _PREFILTER.search(command):
            return None
        shell = _BASH if tool_name == "Bash" else _PS
        return _analyze(command, shell, _abs_base(cwd), 0)
    return None


def deny_reason(denial: Denial, plugin_root: str) -> str:
    root = denial.root
    command = f'uv run --script "{plugin_root}/bin/llmwiki" search "{root}" --q "<distinctive words>"'
    parts = [
        f"{TAG} Searching the LLM wiki at {root} with Grep, grep, rg, findstr or "
        "Select-String is blocked. Read the wiki's content through its search command:",
        command,
        "Then Read the pages from its output that look relevant; each header line shows "
        "a page path relative to the wiki root. Put distinctive words in --q, separated "
        "by spaces; Japanese and English phrasings may be mixed.",
        "Do not search the wiki any other way.",
        "If the wiki is OFF in this session, do not read the wiki at all.",
        "If the user asked for grep itself, tell them it is blocked here and that they "
        "can run it in their own terminal.",
    ]
    if denial.at_root:
        parts.append(
            "If you are looking for files that are not part of the wiki, start the "
            "search in the directory that holds them (for example src/) instead of the "
            "wiki root.")
    return "\n".join(parts)
