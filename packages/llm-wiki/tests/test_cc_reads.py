import contextlib
import io
import itertools
import json
import os
from types import SimpleNamespace

import pytest

from llmwiki import cli
from llmwiki.ingest import cc_log_project as clp
from llmwiki.ingest import cc_reads

SID = "aaaaaaaa-0000-4000-8000-000000000001"
SLUG = "proj"
_UUIDS = itertools.count(1)
_CLOCK = itertools.count(1)

SEARCH_TWO = (
    "derived wiki/derived/a.md\n  matched 1/2: retry\n  L1: # A\n\n"
    "source wiki/b.md\n  matched 2/2: retry, backoff\n  L3: backoff here"
)


def _run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = cli.main(argv)
    return rc, out.getvalue(), err.getvalue()


def _ts():
    n = next(_CLOCK)
    return f"2026-12-01T00:{n // 60:02d}:{n % 60:02d}.000Z"


def _base(rec, cwd, sidechain=False, **extra):
    rec.update({
        "uuid": f"u{next(_UUIDS):06d}",
        "timestamp": _ts(),
        "isSidechain": sidechain,
        "sessionId": SID,
        "cwd": cwd,
    })
    rec.update(extra)
    return rec


def _human(env, text, prompt, **extra):
    return _base({"type": "user", "promptId": prompt,
                  "message": {"role": "user", "content": text}}, env.cwd, **extra)


def _use(env, ident, tool, tool_input, cwd=None, sidechain=False, **extra):
    block = {"type": "tool_use", "id": ident, "name": tool, "input": tool_input}
    return _base({"type": "assistant",
                  "message": {"role": "assistant", "content": [block]}},
                 cwd or env.cwd, sidechain, **extra)


def _result(env, ident, text, prompt, is_error=False, sidechain=False, **extra):
    block = {"type": "tool_result", "tool_use_id": ident, "content": text,
             "is_error": is_error}
    return _base({"type": "user", "promptId": prompt,
                  "message": {"role": "user", "content": [block]}},
                 env.cwd, sidechain, **extra)


def _call(env, ident, tool, tool_input, text, prompt, is_error=False, sidechain=False):
    return [
        _use(env, ident, tool, tool_input, sidechain=sidechain),
        _result(env, ident, text, prompt, is_error, sidechain),
    ]


def _search_cmd(env, operand=None, q="retry backoff"):
    op = f'"{env.root_posix}"' if operand is None else operand
    return {"command": f'uv run --script "/p/bin/llmwiki" search {op} --q "{q}"'}


def _read_input(env, rel):
    return {"file_path": os.path.join(str(env.root), *rel.split("/"))}


def _write_log(env, records, tail="", name=None):
    path = env.proj / (name or f"{SID}.jsonl")
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n" + tail
    path.write_text(body, encoding="utf-8")
    return path


def _write_sub(env, agent_id, records, meta=None):
    sub = env.proj / SID / "subagents"
    sub.mkdir(parents=True, exist_ok=True)
    body = "\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n"
    (sub / f"agent-{agent_id}.jsonl").write_text(body, encoding="utf-8")
    if meta is not None:
        (sub / f"agent-{agent_id}.meta.json").write_text(
            json.dumps(meta), encoding="utf-8")


def _reads(env, *extra):
    return _run(["reads", str(env.root), "--sid", SID, *extra])


@pytest.fixture
def env(tmp_path, monkeypatch):
    cfg = tmp_path / "cfg"
    proj = cfg / "projects" / SLUG
    proj.mkdir(parents=True)
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(cfg))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    ws = tmp_path / "ws"
    root = ws / "_llm-wiki"
    for rel in ("wiki/derived", "raw/derived"):
        (root / rel).mkdir(parents=True)
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    other = ws / "other-wiki"
    (other / "wiki").mkdir(parents=True)
    (other / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    return SimpleNamespace(proj=proj, root=root, root_posix=root.as_posix(),
                           cwd=str(ws), ws=ws, other=other)


def test_search_with_two_hits_lists_query_and_pages_and_counts(env):
    _write_log(env, [_human(env, "retry?", "p1"),
                     *_call(env, "t1", "Bash", _search_cmd(env), SEARCH_TWO, "p1")])
    rc, out, _ = _reads(env)
    assert rc == 0
    assert '  search  --q "retry backoff"  -> 2 pages: wiki/derived/a.md, wiki/b.md' in out, (
        "a counted search shows its query and the pages its result named; the wiki's own root is omitted")
    assert "summary: 1 of 1 exchanges referenced the wiki (search 1, pages read 0)" in out, (
        "a search counts as a reference even when no page was Read afterwards")


def test_only_pages_of_this_wiki_are_listed_as_reads(env):
    outside = env.ws / "src" / "x.md"
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Read", _read_input(env, "wiki/derived/a.md"), "body", "p1"),
        *_call(env, "t2", "Read", {"file_path": str(outside)}, "body", "p1"),
    ])
    _, out, _ = _reads(env)
    assert "  read    wiki/derived/a.md\n" in out, "a page under wiki/derived is a counted read"
    assert "x.md" not in out, "a Read outside the wiki root is not listed"
    assert "pages read 1" in out, "only the wiki page is counted"


def test_errored_read_is_marked_and_not_counted(env):
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Read", _read_input(env, "wiki/a.md"), "denied", "p1", is_error=True),
    ])
    _, out, _ = _reads(env)
    assert "  read    wiki/a.md  (error)\n" in out, "an errored Read is listed with the error mark"
    assert "0 of 1 exchanges referenced the wiki (search 0, pages read 0)" in out, (
        "an errored Read is not a reference")


@pytest.mark.parametrize("rel", [
    "index.md", "log.md", "raw/derived/x.md", "wiki/README.md", "wiki/notes.txt",
])
def test_protected_file_that_is_not_a_page_is_marked_and_not_counted(env, rel):
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Read", _read_input(env, rel), "body", "p1"),
    ])
    _, out, _ = _reads(env)
    assert f"  read    {rel}  (not a page)\n" in out, f"{rel} is listed with the not-a-page mark"
    assert "pages read 0" in out, f"{rel} is not counted as a page"


@pytest.mark.parametrize("rel", ["SCHEMA.md", ".llmwiki"])
def test_unprotected_file_of_the_wiki_is_not_listed(env, rel):
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Read", _read_input(env, rel), "body", "p1"),
    ])
    _, out, _ = _reads(env)
    assert "  (no wiki reference)" in out and "  read  " not in out, (
        f"{rel} is outside the protected area and leaves no line")


def test_subagent_calls_join_the_exchange_of_their_own_prompt_id(env):
    main = [
        _human(env, "first", "p1"),
        *_call(env, "m1", "Agent", {"prompt": "x"}, "done", "p1"),
        _human(env, "second", "p2"),
        *_call(env, "m2", "Agent", {"prompt": "y"}, "done", "p2"),
    ]
    _write_log(env, main)
    _write_sub(env, "aaa", [
        *_call(env, "s1", "Read", _read_input(env, "wiki/a.md"), "b", "p1", sidechain=True),
    ], meta={"agentType": "general-purpose"})
    _write_sub(env, "bbb", [
        *_call(env, "s2", "Read", _read_input(env, "wiki/b.md"), "b", "p1", sidechain=True),
    ], meta={"agentType": "Explore", "parentAgentId": "aaa"})
    _write_sub(env, "ccc", [
        *_call(env, "s3", "Read", _read_input(env, "wiki/c.md"), "b", "p1", sidechain=True),
        *_call(env, "s4", "Read", _read_input(env, "wiki/d.md"), "b", "p2", sidechain=True),
    ], meta={"agentType": "general-purpose"})
    _, out, _ = _reads(env)
    first, second = out.split("exchange 2", 1)
    assert "wiki/a.md  [subagent general-purpose]" in first, "a subagent Read joins the exchange of its prompt id"
    assert "wiki/b.md  [subagent Explore]" in first, "a nested subagent Read joins its exchange too"
    assert "wiki/c.md" in first and "wiki/c.md" not in second, (
        "a background subagent's early call stays with the first exchange")
    assert "wiki/d.md  [subagent general-purpose]" in second, (
        "a background subagent's later call follows its later prompt id into the second exchange")


def test_subagent_without_meta_is_named_by_its_id(env):
    _write_log(env, [_human(env, "q", "p1")])
    _write_sub(env, "abc123", [
        *_call(env, "s1", "Read", _read_input(env, "wiki/a.md"), "b", "p1", sidechain=True),
    ])
    _, out, _ = _reads(env)
    assert "wiki/a.md  [subagent abc123]" in out, "without a meta file the subagent is shown by its id"


def test_subagent_call_with_unknown_prompt_id_goes_to_its_own_section(env):
    _write_log(env, [_human(env, "q", "p1")])
    _write_sub(env, "abc", [
        *_call(env, "s1", "Read", _read_input(env, "wiki/a.md"), "b", "zzz", sidechain=True),
    ])
    _, out, _ = _reads(env)
    assert "exchange not determined\n  read    wiki/a.md  [subagent abc]" in out, (
        "a call whose exchange cannot be decided is listed apart")
    assert "1 of 1 exchanges" not in out, "an undecided call is not attributed to an exchange"


def test_call_before_the_first_exchange_is_listed_in_its_own_section(env):
    _write_log(env, [
        *_call(env, "t0", "Read", _read_input(env, "wiki/a.md"), "b", "p0"),
        _human(env, "q", "p1"),
    ])
    _, out, _ = _reads(env)
    assert "before the first exchange\n  read    wiki/a.md\nexchange 1" in out, (
        "a call recorded before any human exchange is listed in its own section")


def test_denied_and_failed_calls_leave_no_line(env):
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Grep", {"pattern": "x", "path": str(env.root)}, "blocked", "p1",
               is_error=True),
        *_call(env, "t2", "Bash", _search_cmd(env), "NOT-A-WIKI", "p1", is_error=True),
    ])
    _, out, _ = _reads(env)
    assert "(no wiki reference)" in out, "a denied Grep and a failed search are not references"
    assert "  search  " not in out, "a failed search leaves no search line"


def test_plugin_agent_calls_are_listed_but_not_counted(env):
    _write_log(env, [_human(env, "q", "p1")])
    _write_sub(env, "ing", [
        *_call(env, "s1", "Read", _read_input(env, "wiki/a.md"), "b", "p1", sidechain=True),
        *_call(env, "s2", "Read", _read_input(env, "raw/derived/r.md"), "b", "p1", sidechain=True),
    ], meta={"agentType": "llm-wiki:wiki-ingest-extract"})
    _, out, _ = _reads(env)
    assert "  read    wiki/a.md  [llm-wiki:wiki-ingest-extract]\n" in out, (
        "a plugin agent's Read is listed with the agent's tag")
    assert "raw/derived/r.md  (not a page)  [llm-wiki:wiki-ingest-extract]" in out, (
        "both the mark and the tag are shown")
    assert "0 of 1 exchanges referenced the wiki (search 0, pages read 0)" in out, (
        "a plugin agent's work is not a reference")


def test_search_root_operand_forms(env):
    ops = [
        ('"$WIKI_ROOT"', "variable"),
        ("_llm-wiki", "relative"),
        (f'"{env.other.as_posix()}"', "other"),
        (None, "literal"),
    ]
    records = [_human(env, "q", "p1")]
    for n, (op, _label) in enumerate(ops):
        records += _call(env, f"t{n}", "Bash", _search_cmd(env, op, q=f"w{n}"), "", "p1")
    _write_log(env, records)
    _, out, _ = _reads(env)
    assert '  search  "$WIKI_ROOT"  --q "w0"' in out, "a variable operand is counted and shown as written"
    assert '  search  "_llm-wiki"  --q "w1"' in out, "a relative operand is counted and shown as written"
    assert '--q "w2"' not in out, "the absolute path of another wiki is not this wiki's search"
    assert '  search  --q "w3"' in out, "the literal root is counted and its operand omitted"
    assert "(search 3, pages read 0)" in out, "three of the four searches count"


@pytest.mark.parametrize("form", [
    "native",
    "posix",
    "backslash",
    "relative",
    pytest.param("msys", marks=pytest.mark.skipif(os.name != "nt", reason="drive-letter paths only")),
    pytest.param("upper", marks=pytest.mark.skipif(os.name != "nt", reason="case-insensitive paths only")),
])
def test_read_path_forms_resolve_to_the_same_root(env, form):
    page = env.root / "wiki" / "a.md"
    path = {
        "native": str(page),
        "posix": page.as_posix(),
        "backslash": str(page).replace("/", "\\"),
        "relative": "_llm-wiki/wiki/a.md",
        "msys": "/" + page.as_posix()[0].lower() + page.as_posix()[2:] if os.name == "nt" else "",
        "upper": page.as_posix().upper() if os.name == "nt" else "",
    }[form]
    _write_log(env, [
        _human(env, "q", "p1"),
        *_call(env, "t1", "Read", {"file_path": path}, "b", "p1"),
    ])
    _, out, _ = _reads(env)
    shown = "wiki/a.md" if form != "upper" else "WIKI/A.MD"
    assert f"  read    {shown}\n" in out, f"the {form} form of the path matches the wiki root"


def test_search_operand_in_windows_and_msys_forms_matches_the_root(env):
    root = env.root_posix
    if os.name == "nt":
        operands = [f'"{root}"', f'"{root.replace("/", chr(92))}"',
                    f'"/{root[0].lower()}{root[2:]}"']
    else:
        operands = [f'"{root}"', f'"{root}/"']
    records = [_human(env, "q", "p1")]
    for n, op in enumerate(operands):
        records += _call(env, f"t{n}", "Bash", _search_cmd(env, op, q=f"w{n}"), "", "p1")
    _write_log(env, records)
    _, out, _ = _reads(env)
    for n in range(len(operands)):
        assert f'  search  --q "w{n}"' in out, f"operand form {n} is recognised as this wiki's root"


def test_non_human_chunks_do_not_start_exchanges(env):
    notice = _base({"type": "user", "promptId": "p2", "origin": {"kind": "task-notification"},
                    "message": {"role": "user", "content": "<task-notification>done</task-notification>"}},
                   env.cwd)
    peer = _base({"type": "user", "promptId": "p3", "origin": {"kind": "peer"},
                  "message": {"role": "user", "content": "hello from another session"}}, env.cwd)
    slash = _base({"type": "user", "promptId": "p4",
                   "message": {"role": "user", "content": (
                       "<command-name>/clear</command-name><command-message>clear</command-message>"
                       "<command-args></command-args>")}}, env.cwd)
    summary = _base({"type": "user", "promptId": "p5", "isCompactSummary": True,
                     "message": {"role": "user", "content": "This session is being continued"}},
                    env.cwd)
    _write_log(env, [
        _human(env, "first question", "p1"),
        *_call(env, "t1", "Bash", _search_cmd(env), SEARCH_TWO, "p1"),
        notice,
        *_call(env, "t2", "Read", _read_input(env, "wiki/b.md"), "b", "p2"),
        peer, slash, summary,
        _human(env, "thanks", "p6"),
    ])
    _, out, _ = _reads(env)
    assert out.count("\nexchange ") == 2, "only the two human messages start exchanges"
    first, second = out.split("exchange 2", 1)
    assert "read    wiki/b.md" in first, "a call after a notification stays with the preceding exchange"
    assert "(no wiki reference)" in second, "an exchange without references says so"
    assert "summary: 1 of 2 exchanges referenced the wiki (search 1, pages read 1)" in out, (
        "the summary counts exchanges with a counted line and the counted calls")


def test_last_limits_the_listing_and_the_summary(env):
    _write_log(env, [
        _human(env, "one", "p1"),
        *_call(env, "t1", "Bash", _search_cmd(env), SEARCH_TWO, "p1"),
        _human(env, "two", "p2"),
        *_call(env, "t2", "Read", _read_input(env, "wiki/b.md"), "b", "p2"),
    ])
    rc, out, _ = _reads(env, "--last", "1")
    assert rc == 0
    assert "exchange 1" not in out and "exchange 2" in out, "--last 1 lists only the final exchange"
    assert "summary: 1 of 1 exchanges referenced the wiki (search 0, pages read 1)" in out, (
        "the summary covers only the listed exchanges")


def test_last_equals_form_is_accepted(env):
    _write_log(env, [_human(env, "one", "p1"), _human(env, "two", "p2")])
    rc, out, _ = _run(["reads", str(env.root), f"--sid={SID}", "--last=1"])
    assert rc == 0 and "exchange 1" not in out, "the --opt=value spelling works"


def test_missing_session_log_is_rc2_with_sentinel(env):
    rc, out, err = _run(["reads", str(env.root), "--sid", "bbbbbbbb-0000-4000-8000-000000000002"])
    assert rc == 2 and err.strip() == "NO-SESSION-LOG bbbbbbbb-0000-4000-8000-000000000002", (
        "an unknown session id is a sentinel on stderr with rc 2")
    assert out == "", "nothing is printed on stdout when the session is missing"


def test_session_id_with_path_characters_is_not_found(env):
    rc, _, err = _run(["reads", str(env.root), "--sid", "../x"])
    assert rc == 2 and "NO-SESSION-LOG" in err, "a session id that is not a plain id never reaches the file system"


def test_non_wiki_root_is_rc2_sentinel(env, tmp_path):
    rc, _, err = _run(["reads", str(tmp_path / "ws"), "--sid", SID])
    assert rc == 2 and err.strip() == "NOT-A-WIKI", "a directory without the marker is refused"


@pytest.mark.parametrize("argv", [
    ["reads"],
    ["reads", "ROOT"],
    ["reads", "--sid", "x"],
    ["reads", "ROOT", "--sid"],
    ["reads", "ROOT", "--sid", "x", "--last", "0"],
    ["reads", "ROOT", "--sid", "x", "--last", "abc"],
    ["reads", "ROOT", "--sid", "x", "--last"],
    ["reads", "ROOT", "--sid", "x", "--bogus"],
    ["reads", "ROOT", "other", "--sid", "x"],
], ids=lambda a: "_".join(a))
def test_bad_arguments_are_ex_usage(env, argv):
    argv = [str(env.root) if a == "ROOT" else a for a in argv]
    rc, out, err = _run(argv)
    assert rc == cli.EX_USAGE and "usage: reads" in err and out == "", (
        "a malformed command line is a usage error, not a sentinel")


def test_qmd_shaped_result_still_yields_its_pages(env):
    text = ("derived wiki/derived/a.md\n  matched 0/2 (ranked by qmd)\n  L1: # A\n\n"
            "source wiki/b.md\n  matched 0/2 (ranked by qmd)\n  L1: # B")
    _write_log(env, [_human(env, "q", "p1"),
                     *_call(env, "t1", "Bash", _search_cmd(env), text, "p1")])
    _, out, _ = _reads(env)
    assert "-> 2 pages: wiki/derived/a.md, wiki/b.md" in out, (
        "a ranked-by-qmd block has the same header line and lists its page")


def test_search_without_a_match_lists_zero_pages_and_still_counts(env):
    _write_log(env, [_human(env, "q", "p1"),
                     *_call(env, "t1", "Bash", _search_cmd(env),
                            "[search] no page matched: retry", "p1")])
    _, out, _ = _reads(env)
    assert "-> 0 pages" in out and "(search 1, pages read 0)" in out, (
        "a search that matched nothing is still a search the model ran")


def test_single_page_result_is_singular(env):
    _write_log(env, [_human(env, "q", "p1"),
                     *_call(env, "t1", "Bash", _search_cmd(env),
                            "derived wiki/derived/a.md\n  L1: x", "p1")])
    _, out, _ = _reads(env)
    assert "-> 1 page: wiki/derived/a.md" in out, "one hit reads as one page"


def test_duplicated_tool_use_ids_and_request_copies_count_once(env):
    calls = _call(env, "t1", "Bash", _search_cmd(env), SEARCH_TWO, "p1")
    blob = {"type": "api-request-blob", "uuid": "blob1",
            "message": {"role": "assistant", "content": [calls[0]["message"]["content"][0]]}}
    _write_log(env, [_human(env, "q", "p1"), blob, *calls, _human(env, "again", "p2"),
                     calls[0], calls[1]])
    _, out, _ = _reads(env)
    assert out.count("  search  ") == 1, "a request copy and a forked copy of one call are one call"
    assert "(search 1, pages read 0)" in out, "the duplicate is not counted twice"


def test_unfinished_last_line_is_skipped(env):
    _write_log(env, [_human(env, "q", "p1"),
                     *_call(env, "t1", "Read", _read_input(env, "wiki/a.md"), "b", "p1")],
               tail='{"type":"user","message":{"role":"us')
    rc, out, _ = _reads(env)
    assert rc == 0 and "pages read 1" in out, "a half-written final line does not stop the report"


def test_header_line_shows_session_and_root_and_exchange_heading(env):
    _write_log(env, [_human(env, "line one\nline two " + "x" * 80, "p1")])
    _, out, _ = _reads(env)
    lines = out.splitlines()
    assert lines[0] == f"session {SID}  wiki {str(env.root).replace(chr(92), '/')}", (
        "the first line names the session and the wiki root")
    assert lines[1].startswith('exchange 1  2026-12-01T00:') and lines[1].endswith('"'), (
        "the exchange heading carries the log's timestamp and a quoted head")
    head = lines[1].split('  "', 1)[1][:-1]
    assert head.startswith("line one line two ") and len(head) == 60, (
        "newlines become spaces and the head is cut at 60 characters")


_CASES = {
    "human": {"message": {"role": "user", "content": "hello"}, "origin": {"kind": "human"}},
    "no-origin": {"message": {"role": "user", "content": "hello"}},
    "notification-origin": {"message": {"role": "user", "content": "x"},
                            "origin": {"kind": "task-notification"}},
    "notification-text": {"message": {"role": "user",
                                      "content": "<task-notification>x</task-notification>"}},
    "interrupt-marker": {"message": {"role": "user", "content": "[Request interrupted by user]"}},
    "peer": {"message": {"role": "user", "content": "x"}, "origin": {"kind": "peer"}},
    "origin-without-kind": {"message": {"role": "user", "content": "hello"}, "origin": {}},
    "meta": {"message": {"role": "user", "content": "hello"}, "isMeta": True},
    "sidechain": {"message": {"role": "user", "content": "hello"}, "isSidechain": True},
    "empty": {"message": {"role": "user", "content": ""}},
    "blank": {"message": {"role": "user", "content": "  \n "}},
    "slash-wrapper": {"message": {"role": "user", "content": (
        "<command-name>/x</command-name><command-message>x</command-message>"
        "<command-args></command-args>")}},
    "local-stdout": {"message": {"role": "user",
                                 "content": "<local-command-stdout>ok</local-command-stdout>"}},
    "reminder-only": {"message": {"role": "user",
                                  "content": "<system-reminder>r</system-reminder>"}},
    "reminder-and-text": {"message": {"role": "user",
                                      "content": "<system-reminder>r</system-reminder>\nreal"}},
    "wiki-file-line": {"message": {"role": "user", "content": "/wiki-file --last=2"}},
    "compact": {"message": {"role": "user", "content": "recap"}, "isCompactSummary": True},
    "assistant": {"message": {"role": "assistant", "content": "hello"}},
    "tool-result": {"message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": "t", "content": "x"}]}},
    "text-blocks": {"message": {"role": "user", "content": [
        {"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}},
    "meta-notification-text": {"message": {"role": "user",
                                           "content": "<task-notification>x"}, "isMeta": True},
    "mode-header": {"message": {"role": "user", "content": (
        "Two response axes:\n- Role: x\n- Mode: y\nPrecedence: z\nmode: survey\n\nreal text")}},
}


@pytest.mark.parametrize("name", sorted(_CASES))
def test_exchange_start_agrees_with_the_projection(name):
    rec = {"type": _CASES[name]["message"]["role"], "uuid": "u1", **_CASES[name]}
    message = rec["message"]
    content = message["content"]
    blocks = ([{"type": "text", "text": content}] if isinstance(content, str)
              else [b for b in content if b.get("type") == "text"])
    rows = [("u1", SID, message["role"], "2026-12-01 00:00:00", i, "text", b["text"],
             bool(rec.get("isMeta")), bool(rec.get("isSidechain")),
             bool(rec.get("isCompactSummary")), (rec.get("origin") or {}).get("kind"), None)
            for i, b in enumerate(blocks)]
    turns = clp._group_rows_to_turns(rows)
    expected = bool(turns) and clp._is_exchange_start(turns[0], clp._turn_text_for_hash(turns[0]))
    assert cc_reads.is_exchange_start(rec) is expected, (
        f"{name}: the reader and the projection must give the same answer")


def test_boilerplate_patterns_are_the_projections_patterns():
    mine = [(p.pattern, p.flags) for p in cc_reads._BOILERPLATE_PATTERNS]
    theirs = [(p.pattern, p.flags) for p in clp._BOILERPLATE_PATTERNS]
    assert mine == theirs, "the copied strip rules must stay equal to the projection's"
