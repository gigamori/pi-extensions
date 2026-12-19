import os
import re
from types import SimpleNamespace

import pytest


def _guard():
    import llmwiki.core.read_guard as read_guard

    return read_guard


def _check(tool, tool_input, cwd):
    return _guard().check(tool, tool_input, str(cwd))


@pytest.fixture
def tree(tmp_path):
    ws = tmp_path / "ws"
    root = ws / "_llm-wiki"
    for rel in ("wiki/derived", "raw", ".qmd"):
        (root / rel).mkdir(parents=True)
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    for rel, body in {
        "wiki/derived/p.md": "# P\n\nbackoff\n",
        "raw/r.md": "raw backoff\n",
        ".qmd/index.sqlite": "x",
        "index.md": "# Index\n",
        "log.md": "# Log\n",
        "SCHEMA.md": "# SCHEMA\n",
        ".llm-wiki-view.log": "[wiki-view] serving 1 pages\n",
    }.items():
        (root / rel).write_text(body, encoding="utf-8")
    (ws / "src").mkdir()
    (ws / "src" / "a.py").write_text("x = 1\n", encoding="utf-8")
    other = ws / "other-wiki"
    (other / "wiki").mkdir(parents=True)
    (other / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (other / "wiki" / "x.md").write_text("# X\n", encoding="utf-8")
    pj = ws / "_projects" / "pj" / "wiki"
    (pj / "wiki").mkdir(parents=True)
    (pj / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (pj / "wiki" / "q.md").write_text("# Q\n", encoding="utf-8")
    plain = ws / "plain"
    plain.mkdir()
    (plain / "f.txt").write_text("backoff\n", encoding="utf-8")
    plugin = tmp_path / "plugin"
    (plugin / "bin").mkdir(parents=True)
    return SimpleNamespace(
        ws=ws, root=root, other=other, pj=pj, plain=plain, plugin=plugin)


def _fmt(template, tree):
    return (template
            .replace("<root>", tree.root.as_posix())
            .replace("<winroot>", str(tree.root).replace("/", "\\"))
            .replace("<plugin>", tree.plugin.as_posix()))


def _cwd(tree, key):
    return {"ws": tree.ws, "root": tree.root, "wiki": tree.root / "wiki"}[key]


def _verdict(tree, tool, template, cwd_key):
    return _check(tool, {"command": _fmt(template, tree)}, _cwd(tree, cwd_key))


def _assert_verdict(tree, case, allowed_message):
    case_id, tool, template, cwd_key, denied = case
    result = _verdict(tree, tool, template, cwd_key)
    if denied:
        assert result is not None, f"{case_id}: this search must be denied"
        assert result.root == tree.root.as_posix(), (
            f"{case_id}: the denial must name the wiki root that owns the protected area")
    else:
        assert result is None, f"{case_id}: {allowed_message}"


_GREP_DENIED = {
    "root": lambda t: ({"path": str(t.root)}, t.ws, t.root),
    "wiki-dir": lambda t: ({"path": str(t.root / "wiki")}, t.ws, t.root),
    "page": lambda t: ({"path": str(t.root / "wiki" / "derived" / "p.md")}, t.ws, t.root),
    "raw-dir": lambda t: ({"path": str(t.root / "raw")}, t.ws, t.root),
    "qmd-dir": lambda t: ({"path": str(t.root / ".qmd")}, t.ws, t.root),
    "index-file": lambda t: ({"path": str(t.root / "index.md")}, t.ws, t.root),
    "log-file": lambda t: ({"path": str(t.root / "log.md")}, t.ws, t.root),
    "relative-path": lambda t: ({"path": "_llm-wiki/wiki"}, t.ws, t.root),
    "relative-glob": lambda t: (
        {"path": str(t.ws), "glob": "_llm-wiki/wiki/**/*.md"}, t.ws, t.root),
    "absolute-glob": lambda t: (
        {"path": str(t.ws / "src"), "glob": t.root.as_posix() + "/wiki/**/*.md"},
        t.ws, t.root),
    "pj-shaped-wiki": lambda t: ({"path": str(t.pj / "wiki")}, t.ws, t.pj),
}


@pytest.mark.parametrize("case", sorted(_GREP_DENIED))
def test_grep_tool_targeting_a_protected_area_is_denied(tree, case):
    tool_input, cwd, expected_root = _GREP_DENIED[case](tree)
    denial = _check("Grep", {"pattern": "x", **tool_input}, cwd)
    assert denial is not None, f"{case}: a Grep aimed at wiki content must be denied"
    assert denial.root == expected_root.as_posix(), (
        f"{case}: the denial must name the wiki root that owns the protected area")


_GREP_ALLOWED = {
    "ancestor-without-glob": lambda t: {"path": str(t.ws)},
    "ancestor-with-neutral-glob": lambda t: {"path": str(t.ws), "glob": "**/*.md"},
    "ancestor-with-exclusion-glob": lambda t: {"path": str(t.ws), "glob": "!_llm-wiki/**"},
    "source-dir": lambda t: {"path": str(t.ws / "src")},
    "schema-file": lambda t: {"path": str(t.root / "SCHEMA.md")},
    "viewer-log": lambda t: {"path": str(t.root / ".llm-wiki-view.log")},
    "unmarked-dir": lambda t: {"path": str(t.plain)},
}


@pytest.mark.parametrize("case", sorted(_GREP_ALLOWED))
def test_grep_tool_outside_protected_areas_is_allowed(tree, case):
    tool_input = _GREP_ALLOWED[case](tree)
    assert _check("Grep", {"pattern": "x", **tool_input}, tree.ws) is None, (
        f"{case}: a search rooted above the wiki, an exclusion glob, or a non-content "
        "file in the wiki root is outside the guard")


def test_grep_tool_without_path_is_judged_by_cwd(tree):
    denial = _check("Grep", {"pattern": "x"}, tree.root / "wiki")
    assert denial is not None and denial.root == tree.root.as_posix(), (
        "a Grep with no path searches the working directory, which here is inside the wiki")
    assert _check("Grep", {"pattern": "x"}, tree.ws) is None


_BASH_DENIED = {
    "recursive-grep-on-root": 'grep -rn backoff "<root>"',
    "rg-on-wiki-dir": "rg backoff <root>/wiki",
    "cat-piped-to-grep": "cat <root>/wiki/derived/p.md | grep backoff",
    "find-piped-to-xargs-grep": "find <root> -name '*.md' | xargs grep -l backoff",
    "find-exec-grep": "find <root> -name '*.md' -exec grep -l backoff {} +",
    "cd-then-recursive-grep": "cd <root> && grep -r backoff .",
    "git-grep-with-pathspec": "git grep backoff -- <root>/wiki",
    "bash-c-wrapper": 'bash -c "grep -r backoff <root>"',
    "cmd-c-findstr": 'cmd //c "findstr /s backoff <winroot>\\*.md"',
    "powershell-command-select-string": (
        'powershell -Command "Get-ChildItem <root> -Recurse | Select-String backoff"'),
    "command-substitution-inside-quotes": 'echo "$(grep -r backoff <root>)"',
    "input-redirect": "grep backoff < <root>/wiki/derived/p.md",
    "ripgrep-glob-into-wiki": "rg -g '_llm-wiki/wiki/**' backoff",
    "reserved-word-if": 'if grep -rq backoff "<root>"; then echo found; fi',
    "reserved-word-elif": (
        'if false; then echo no; elif grep -rq backoff "<root>"; then echo found; fi'),
    "reserved-word-then": "if true; then grep -rn backoff <root>/wiki; fi",
    "reserved-word-else": "if false; then echo no; else grep -rn backoff <root>/wiki; fi",
    "reserved-word-while": 'while grep -rq backoff "<root>"; do sleep 1; done',
    "reserved-word-until": 'until grep -rq backoff "<root>"; do sleep 1; done',
    "reserved-word-do": "for i in 1; do grep -n backoff <root>/wiki/derived/p.md; done",
    "negation": "! grep -rn backoff <root>/wiki",
    "brace-group": "{ grep -rn backoff <root>/wiki; }",
    "reserved-word-before-an-assignment": (
        'if FOO=1 grep -rq backoff "<root>"; then echo found; fi'),
    "git-global-option-value-in-a-separate-word": (
        "git --work-tree . grep backoff -- <root>/wiki"),
    "wrapper-option-value-in-a-separate-word": (
        "time -f %e grep -rn backoff <root>/wiki"),
}


@pytest.mark.parametrize("case", sorted(_BASH_DENIED))
def test_bash_search_naming_a_protected_path_is_denied(tree, case):
    _assert_verdict(tree, (case, "Bash", _BASH_DENIED[case], "ws", True), "")


_BASH_PLAIN = {
    "search-verb-with-search-words-in-the-query": (
        'uv run --script "<plugin>/bin/llmwiki" search "<root>" --q "grep rg findstr"',
        "ws"),
    "filing-pipe-with-a-search-word-in-the-body": (
        "printf '%s' \"use grep here\" | uv run --script \"<plugin>/bin/llmwiki\" "
        'file "<root>" wiki/derived/x.md "T"',
        "ws"),
    "cat-of-a-page": ("cat <root>/wiki/derived/p.md", "ws"),
    "reserved-word-as-an-argument": ("echo if grep -rn backoff <root>/wiki", "ws"),
    "ls-of-the-wiki": ("ls <root>/wiki", "ws"),
    "heredoc-body-with-a-grep-line": (
        'uv run --script "<plugin>/bin/llmwiki" file "<root>" wiki/derived/x.md "T" '
        "<<'EOF'\ngrep -rn foo wiki/\nEOF",
        "root"),
    "search-output-filtered-by-grep": (
        'uv run --script "<plugin>/bin/llmwiki" search "<root>" --q backoff | grep derived',
        "ws"),
}


@pytest.mark.parametrize("case", sorted(_BASH_PLAIN))
def test_bash_without_a_search_command_in_command_position_is_allowed(tree, case):
    template, cwd_key = _BASH_PLAIN[case]
    _assert_verdict(
        tree, (case, "Bash", template, cwd_key, False),
        "a search word inside an argument or a heredoc body is not a search command, "
        "and filtering search output stays on the search path")


_BASH_UNPROTECTED = {
    "netstat-pipeline-from-the-wiki-root": (
        'netstat -ano | grep ":17330 " | grep LISTENING | tr -d "\\r" | sed "s/.* //" '
        "| sort -u | xargs -r -I{} taskkill //F //PID {}",
        "root"),
    "grep-of-the-viewer-log": ('grep "serving" .llm-wiki-view.log | tail -1', "root"),
    "grep-of-a-source-file": ("grep -rn backoff src/a.py", "ws"),
    "recursive-grep-from-above-the-wiki": ("grep -r backoff .", "ws"),
    "listing-that-filters-the-wiki-out": (
        "git ls-files | grep -v '^_llm-wiki/' | head -50; echo ---; cat _llm-wiki/log.md",
        "ws"),
    "find-prune-then-grep-with-excluded-dir": (
        "find . -path ./.git -prune -o -path ./_llm-wiki -prune -o -type f -print "
        "| head -80; grep -rniE \"backoff|retry\" --exclude-dir=.git "
        "--exclude-dir=_llm-wiki . | head -60",
        "ws"),
    "listing-then-grep-in-another-pipeline": (
        "ls <root>/wiki; grep backoff src/a.py", "ws"),
}


@pytest.mark.parametrize("case", sorted(_BASH_UNPROTECTED))
def test_bash_search_without_a_protected_path_is_allowed(tree, case):
    template, cwd_key = _BASH_UNPROTECTED[case]
    _assert_verdict(
        tree, (case, "Bash", template, cwd_key, False),
        "patterns are not paths, the viewer log is not wiki content, and a path in "
        "another pipeline is not searched")


_POWERSHELL_CASES = [
    ("select-string-path-glob", r"Select-String -Path <winroot>\wiki\derived\*.md -Pattern backoff", True),
    ("get-childitem-piped-to-sls", r"Get-ChildItem <winroot> -Recurse | sls backoff", True),
    ("findstr-recursive", r"findstr /s backoff <winroot>\*.md", True),
    ("get-content-reads-a-page", r"Get-Content <winroot>\wiki\derived\p.md", False),
]


@pytest.mark.parametrize(
    "case", _POWERSHELL_CASES, ids=[c[0] for c in _POWERSHELL_CASES])
def test_powershell_tool_search_on_wiki_is_denied_and_reading_is_allowed(tree, case):
    case_id, template, denied = case
    _assert_verdict(
        tree, (case_id, "PowerShell", template, "ws", denied),
        "reading a page is not a search and stays allowed")


def test_every_marked_wiki_is_protected_regardless_of_activation_and_toggle(tree):
    other = _check("Grep", {"pattern": "x", "path": str(tree.other / "wiki")}, tree.ws)
    assert other is not None and other.root == tree.other.as_posix(), (
        "a wiki that is not the active one is protected as well")
    toggle_dir = tree.root / ".llmwiki.toggle.d"
    toggle_dir.mkdir()
    (toggle_dir / "sid-a.off").write_text("", encoding="utf-8")
    denial = _check("Grep", {"pattern": "x", "path": str(tree.root)}, tree.ws)
    assert denial is not None, (
        "wiki:off must not become a switch the model can flip to unblock grep")


@pytest.mark.parametrize("tool", ["Read", "Glob", "Write"])
def test_read_glob_and_other_tools_are_never_judged(tree, tool):
    tool_input = {
        "file_path": str(tree.root / "wiki" / "derived" / "p.md"),
        "path": str(tree.root),
        "pattern": "**/*.md",
        "content": "x",
    }
    assert _check(tool, tool_input, tree.root) is None, (
        f"{tool} is not a search tool and must pass whatever path it names")


def test_deny_reason_names_tag_search_command_root_and_user_grep(tree):
    guard = _guard()
    root = tree.root.as_posix()
    plugin = tree.plugin.as_posix()
    reason = guard.deny_reason(guard.Denial(root, False), plugin)
    assert reason.startswith("[llm-wiki:read-guard]"), "the reason must open with the tag"
    assert f'"{plugin}/bin/llmwiki" search "{root}" --q' in reason, (
        "the reason must give the exact search command with absolute paths")
    for word in ("Read", "relative", "OFF", "terminal"):
        assert word in reason, f"the reason must mention {word!r}"


_RECURSIVE_CASES = [
    ("rg-in-the-wiki-dir", "Bash", "rg backoff", "wiki", True),
    ("recursive-grep-in-the-wiki-dir", "Bash", "grep -rn backoff", "wiki", True),
    ("git-grep-in-the-wiki-dir", "Bash", "git grep backoff", "wiki", True),
    ("findstr-s-in-the-wiki-dir", "PowerShell", "findstr /s backoff *.md", "wiki", True),
    ("recursive-grep-above-the-wiki", "Bash", "grep -rn backoff", "ws", False),
    ("grep-without-recursion", "Bash", "grep -n backoff", "wiki", False),
    ("recursive-search-fed-by-a-pipe", "Bash", "cat ../../src/a.py | rg backoff", "wiki", False),
]


@pytest.mark.parametrize(
    "case", _RECURSIVE_CASES, ids=[c[0] for c in _RECURSIVE_CASES])
def test_recursive_search_without_a_path_operand_is_judged_by_the_effective_cwd(tree, case):
    _assert_verdict(
        tree, case, "a recursive search with no path operand searches the working directory")


_CWD_CASES = [
    ("cd-into-wiki-then-rg", "Bash", "cd _llm-wiki/wiki && rg backoff", "ws", True),
    ("cd-into-root-then-grep-named-dir", "Bash",
     "cd _llm-wiki && grep -rn backoff wiki", "ws", True),
    ("git-dash-c-grep", "Bash", "git -C _llm-wiki grep backoff", "ws", True),
    ("set-location-then-select-string", "PowerShell",
     r"Set-Location _llm-wiki; Select-String -Path wiki\derived\*.md -Pattern backoff",
     "ws", True),
    ("cd-out-of-the-wiki-then-grep", "Bash", "cd ../src && grep -rn backoff .", "root", False),
]


@pytest.mark.parametrize("case", _CWD_CASES, ids=[c[0] for c in _CWD_CASES])
def test_effective_cwd_follows_cd_and_set_location(tree, case):
    _assert_verdict(
        tree, case, "after leaving the wiki the working directory is no longer protected")


_EXCLUSION_CASES = [
    ("exclude-dir-with-equals", "Bash",
     "grep -rn backoff --exclude-dir=_llm-wiki .", "ws", False),
    ("exclude-dir-with-separate-value", "Bash",
     "grep -rn backoff --exclude-dir _llm-wiki .", "ws", False),
    ("find-path-prune-fed-to-grep", "Bash",
     "find . -path ./_llm-wiki -prune -o -name '*.md' -print | xargs grep -l backoff",
     "ws", False),
    ("get-childitem-exclude", "PowerShell",
     "Get-ChildItem . -Recurse -Exclude _llm-wiki | Select-String backoff", "ws", False),
    ("ignore-case-flag-does-not-swallow-the-path", "Bash",
     "grep -r backoff --ignore-case <root>/wiki", "ws", True),
    ("ripgrep-ignore-case-flag-does-not-swallow-the-path", "Bash",
     "rg backoff --ignore-case <root>/wiki", "ws", True),
    ("exclude-from-with-separate-value", "Bash",
     "grep -rn backoff --exclude-from _llm-wiki .", "ws", False),
    ("ripgrep-ignore-file-with-separate-value", "Bash",
     "rg backoff --ignore-file _llm-wiki .", "ws", False),
]


@pytest.mark.parametrize(
    "case", _EXCLUSION_CASES, ids=[c[0] for c in _EXCLUSION_CASES])
def test_exclusion_option_values_and_find_expressions_are_not_candidates(tree, case):
    _assert_verdict(
        tree, case, "a value that excludes the wiki is not a request to search it")


_LLMWIKI_CASES = [
    ("search-verb-then-grep-on-root", "Bash",
     'uv run --script "<plugin>/bin/llmwiki" search "<root>" --q backoff; '
     'grep -rn backoff "<root>"', "ws", True),
    ("grep-on-a-page-feeding-the-search-verb", "Bash",
     'cat <root>/wiki/derived/p.md | grep backoff | '
     'uv run --script "<plugin>/bin/llmwiki" search "<root>" --q x', "ws", True),
]


@pytest.mark.parametrize(
    "case", _LLMWIKI_CASES, ids=[c[0] for c in _LLMWIKI_CASES])
def test_llmwiki_invocations_exempt_only_their_own_words(tree, case):
    _assert_verdict(
        tree, case,
        "adding a llmwiki call to a command line must not unblock a grep elsewhere in it")


_BODY_CASES = [
    ("command-after-a-heredoc-is-judged", "Bash",
     'uv run --script "<plugin>/bin/llmwiki" file "<root>" wiki/derived/x.md "T" '
     "<<'EOF'\nbody line\nEOF\ngrep -rn backoff \"<root>\"", "ws", True),
    ("heredoc-body-is-dropped", "Bash",
     "cat <<'EOF' > note.md\ngrep -rn x <root>/wiki\nEOF", "ws", False),
    ("here-string-body-is-dropped", "PowerShell",
     "@'\nSelect-String -Path <winroot>\\wiki\\*.md -Pattern x\n'@ | Set-Content note.txt",
     "ws", False),
]


@pytest.mark.parametrize("case", _BODY_CASES, ids=[c[0] for c in _BODY_CASES])
def test_heredoc_and_here_string_bodies_are_dropped_but_commands_after_them_are_judged(
        tree, case):
    _assert_verdict(
        tree, case, "a body handed to a command as input is text, not a command to judge")


def test_denial_marks_when_the_denied_origin_is_the_wiki_root_itself(tree):
    guard = _guard()
    plugin = tree.plugin.as_posix()
    at_root = [
        _check("Grep", {"pattern": "x", "path": str(tree.root)}, tree.ws),
        _check("Bash", {"command": "grep -rn x ."}, tree.root),
    ]
    for denial in at_root:
        assert denial is not None and denial.at_root is True, (
            "a search whose only protected origin is the wiki root itself is marked at_root")
        assert "src/" in guard.deny_reason(denial, plugin), (
            "at the wiki root the reason must point at a directory outside the wiki")
    inner = _check("Grep", {"pattern": "x", "path": str(tree.root / "wiki")}, tree.ws)
    assert inner is not None and inner.at_root is False
    assert "src/" not in guard.deny_reason(inner, plugin), (
        "the hint about other directories belongs to the wiki-root case only")


def _is_unc(path):
    return str(path).startswith(("//", "\\\\"))


def _is_drive_root(path):
    return re.fullmatch(r"[A-Za-z]:[/\\]?", str(path)) is not None


def _record_fs_queries(monkeypatch, read_guard):
    queries = []
    real_exists = os.path.exists
    real_detect = read_guard.marker.detect

    def exists(path):
        queries.append(("exists", str(path)))
        if _is_unc(path) or _is_drive_root(path):
            return False
        return real_exists(path)

    def detect(directory):
        queries.append(("detect", str(directory)))
        if _is_unc(directory):
            return None
        return real_detect(directory)

    monkeypatch.setattr(os.path, "exists", exists)
    monkeypatch.setattr(read_guard.marker, "detect", detect)
    return queries


_FS_QUERY_CASES = [
    ("unc-word-is-skipped", "Bash", "grep -rn x //nosuchhost-fs-probe/share/wiki", "ws"),
    ("bash-cd-to-a-unc-share", "Bash",
     "cd //nosuchhost-fs-probe/share && grep -r backoff foo", "ws"),
    ("git-dash-c-a-unc-share", "Bash",
     "git -C //nosuchhost-fs-probe/share grep backoff", "ws"),
    ("powershell-set-location-to-a-unc-share", "PowerShell",
     r"Set-Location \\nosuchhost-fs-probe\share; findstr /s backoff *.md", "ws"),
    ("powershell-pushd-to-a-unc-share", "PowerShell",
     r"pushd \\nosuchhost-fs-probe\share; rg backoff", "ws"),
    ("powershell-backslash-unc-operand", "PowerShell",
     r"findstr /s backoff \\nosuchhost-fs-probe\share\*.md", "ws"),
    ("carriage-return-escape-in-a-pipeline", "Bash",
     'printf x | tr -d "\\r" | grep y', "root"),
    ("cmd-switches-after-dir", "Bash",
     'cmd //c "dir /s /b <winroot>\\wiki | findstr backoff"', "ws"),
]


@pytest.mark.parametrize("case", _FS_QUERY_CASES, ids=[c[0] for c in _FS_QUERY_CASES])
def test_guard_never_queries_the_filesystem_at_a_unc_path_or_a_bare_drive_root(
        tree, monkeypatch, case):
    case_id, tool, template, cwd_key = case
    queries = _record_fs_queries(monkeypatch, _guard())
    _verdict(tree, tool, template, cwd_key)
    unc = [q for q in queries if _is_unc(q[1])]
    roots = [q for q in queries if q[0] == "exists" and _is_drive_root(q[1])]
    assert unc == [], (
        f"{case_id}: a UNC path can stall the hook on name resolution, so it must never "
        f"be looked up: {unc}")
    assert roots == [], (
        f"{case_id}: a bare drive root is not a path operand, so it must never be "
        f"looked up: {roots}")


_INVOCATION_CASES = [
    ("plain-uv-run", "Bash", 'uv run --script "/p/bin/llmwiki" search "/r" --q "a b"',
     [("llmwiki", "search", ["/r", "--q", "a b"])]),
    ("direct-entry", "Bash", "cd /x && /p/bin/llmwiki lint /r | head",
     [("llmwiki", "lint", ["/r"])]),
    ("ingest-entry-in-substitution", "Bash",
     'echo "$(uv run --script /p/bin/llmwiki-ingest begin x)"',
     [("llmwiki-ingest", "begin", ["x"])]),
    ("shell-c-string", "Bash", "bash -c 'uv run --script /p/bin/llmwiki search /r --q x'",
     [("llmwiki", "search", ["/r", "--q", "x"])]),
    ("two-in-a-row", "Bash",
     "/p/bin/llmwiki search /r --q a; /p/bin/llmwiki-view view /r",
     [("llmwiki", "search", ["/r", "--q", "a"]), ("llmwiki-view", "view", ["/r"])]),
    ("no-verb", "Bash", "uv run --script /p/bin/llmwiki", [("llmwiki", "", [])]),
    ("mention-only", "Bash", "echo llmwiki search; grep llmwiki notes.txt", []),
    ("powershell", "PowerShell",
     r'& uv run --script "C:\p\bin\llmwiki" search "C:\r" --q x',
     [("llmwiki", "search", [r"C:\r", "--q", "x"])]),
    ("other-tool", "Read", "uv run --script /p/bin/llmwiki search /r", []),
]


@pytest.mark.parametrize("case", _INVOCATION_CASES, ids=[c[0] for c in _INVOCATION_CASES])
def test_llmwiki_invocations_returns_entry_verb_and_args(case):
    case_id, tool, command, expected = case
    found = _guard().llmwiki_invocations(tool, command)
    assert found == expected, f"{case_id}: entry, verb and arguments of each llmwiki call"


def test_llmwiki_invocations_raises_on_an_unparsable_command():
    with pytest.raises(ValueError):
        _guard().llmwiki_invocations("Bash", 'uv run --script "/p/bin/llmwiki search')


def test_llmwiki_invocation_is_not_a_search_for_the_guard(tree):
    command = f'uv run --script "{tree.plugin.as_posix()}/bin/llmwiki" search "{tree.root.as_posix()}" --q x'
    assert _check("Bash", {"command": command}, tree.ws) is None, (
        "adding the invocation reader leaves the guard's verdict on a search verb call unchanged")
