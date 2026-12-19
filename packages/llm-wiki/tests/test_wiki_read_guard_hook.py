import json
import subprocess
import sys
from pathlib import Path

import pytest

_HOOK = Path(__file__).resolve().parents[1] / "hooks" / "wiki_read_guard.py"

if not _HOOK.exists():
    pytest.skip(
        "hooks/wiki_read_guard.py is CC-only; not present in this harness",
        allow_module_level=True,
    )


@pytest.fixture
def wiki(tmp_path):
    ws = tmp_path / "ws"
    root = ws / "_llm-wiki"
    (root / "wiki" / "derived").mkdir(parents=True)
    (root / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    (root / "wiki" / "derived" / "p.md").write_text("# P\n\nbackoff\n", encoding="utf-8")
    (ws / "src").mkdir()
    (ws / "src" / "a.py").write_text("x = 1\n", encoding="utf-8")
    return ws, root


def _run(stdin_text):
    return subprocess.run(
        [sys.executable, str(_HOOK)],
        input=stdin_text, capture_output=True, text=True,
        encoding="utf-8", timeout=30,
    )


def _payload(tool_name, tool_input, cwd):
    return json.dumps({
        "tool_name": tool_name,
        "tool_input": tool_input,
        "cwd": str(cwd),
        "session_id": "s",
    })


def test_hook_emits_pretooluse_deny_for_grep_on_wiki(wiki):
    ws, root = wiki
    r = _run(_payload("Grep", {"pattern": "x", "path": str(root)}, ws))
    assert r.returncode == 0
    out = json.loads(r.stdout)["hookSpecificOutput"]
    assert out["hookEventName"] == "PreToolUse"
    assert out["permissionDecision"] == "deny"
    reason = out["permissionDecisionReason"]
    assert "[llm-wiki:read-guard]" in reason
    assert f"{_HOOK.parents[1].as_posix()}/bin/llmwiki" in reason, (
        "the reason must give the search command under this plugin's own root")


def test_hook_prints_nothing_when_allowed(wiki):
    ws, _ = wiki
    r = _run(_payload("Grep", {"pattern": "x", "path": str(ws / "src")}, ws))
    assert r.returncode == 0
    assert r.stdout == "", "an allowed call must produce no output at all"


def test_hook_allows_on_malformed_payload(wiki):
    ws, root = wiki
    garbage = _run("not json")
    assert garbage.returncode == 0
    assert garbage.stdout == ""
    unclosed = _run(_payload("Bash", {"command": f'grep -r "x {root}'}, ws))
    assert unclosed.returncode == 0
    assert unclosed.stdout == "", (
        "a command that cannot be parsed must be allowed, never blocked")
