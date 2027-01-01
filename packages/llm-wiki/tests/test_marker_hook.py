import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

_HOOK = (
    Path(__file__).resolve().parents[1] / "hooks" / "wiki_marker_inject.py"
)

if not _HOOK.exists():
    pytest.skip(
        "hooks/wiki_marker_inject.py is CC-only; not present in this harness",
        allow_module_level=True,
    )


def _run(cwd: Path, prompt: str = "hello", session_id: str = "", env=None):
    payload = {"cwd": str(cwd), "prompt": prompt}
    if session_id:
        payload["session_id"] = session_id
    return subprocess.run(
        [sys.executable, str(_HOOK)],
        input=json.dumps(payload), capture_output=True, text=True,
        encoding="utf-8", timeout=30, env=env,
    )


def _ctx(r):
    return json.loads(r.stdout)["hookSpecificOutput"]["additionalContext"]


def _make_wiki(path: Path):
    path.mkdir(parents=True, exist_ok=True)
    (path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")


def _write_state(cwd: Path, project: str, name: str):
    state_dir = cwd / "_projects" / "_state"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / name).write_text(json.dumps({"project": project}), encoding="utf-8")


def test_emits_wiki_active_when_marker_present(tmp_path):
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n", encoding="utf-8")
    r = _run(tmp_path)
    assert r.returncode == 0
    ctx = _ctx(r)
    assert "wiki-active" in ctx
    assert json.loads(r.stdout)["hookSpecificOutput"]["hookEventName"] == "UserPromptSubmit"


def test_empty_exit_when_dormant(tmp_path):
    r = _run(tmp_path)
    assert r.returncode == 0
    assert r.stdout.strip() == ""


def test_on_emits_wiki_on_leading_line_directive(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, session_id="sid-a"))
    assert "[wiki:on]" in ctx
    assert "wiki-active" in ctx


def test_off_suppresses_injection_and_emits_off_notice(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, prompt="please wiki:off now", session_id="sid-a"))
    assert "[wiki:off]" in ctx
    assert "wiki-active" not in ctx
    assert "active wiki:" not in ctx, "the discovery line is suppressed entirely while off"


def test_toggle_is_sticky_and_reversible(tmp_path):
    _make_wiki(tmp_path)
    _run(tmp_path, prompt="wiki:off", session_id="sid-a")
    ctx_still_off = _ctx(_run(tmp_path, prompt="hello", session_id="sid-a"))
    assert "[wiki:off]" in ctx_still_off
    ctx_back_on = _ctx(_run(tmp_path, prompt="wiki:on", session_id="sid-a"))
    assert "wiki-active" in ctx_back_on
    assert "[wiki:on]" in ctx_back_on


def test_new_session_starts_on_despite_other_session_off(tmp_path):
    _make_wiki(tmp_path)
    _run(tmp_path, prompt="wiki:off", session_id="sid-a")
    ctx = _ctx(_run(tmp_path, prompt="hello", session_id="sid-b"))
    assert "wiki-active" in ctx


def test_toggle_ignored_when_unresolved(tmp_path):
    r = _run(tmp_path, prompt="wiki:off", session_id="sid-a")
    assert r.returncode == 0
    assert r.stdout.strip() == ""


def test_pj_scope_injects_coexistence_guide(tmp_path, monkeypatch):
    proot = tmp_path / "roots"
    _make_wiki(proot / "myproj" / "wiki")
    _write_state(tmp_path, "myproj", name="sid-a.json")
    env = dict(os.environ, TASKFLOW_PROJECT_ROOTS=str(proot))
    r = _run(tmp_path, prompt="hello", session_id="sid-a", env=env)
    ctx = _ctx(r)
    unmet = _unmet(
        ("the split guide is injected", "[wiki<->taskflow]" in ctx),
        ("the guide ties the wiki to the taskflow project",
         "This wiki belongs to the taskflow project." in ctx),
        ("the guide keeps what stops being true in the tasks",
         "stays in the project's tasks" in ctx),
        ("the guide leaves filing to the user",
         "an article is filed only when the user chooses to" in ctx),
        ("the guide gives no filing instruction", "PROPOSE" not in ctx),
        ("the guide defines no role for the project's notes",
         "belong in taskflow tasks / project-notes" not in ctx),
    )
    assert not unmet, f"the pj guide must match the agreed split text; unmet: {unmet}"


def test_cwd_scope_has_no_coexistence_guide(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, session_id="sid-a"))
    assert "[wiki<->taskflow]" not in ctx
    assert "wiki-active" in ctx


def test_marker_present_emits_file_tag_fea_and_slug_variants(tmp_path):
    _make_wiki(tmp_path)

    ctx_slug = _ctx(_run(tmp_path, prompt="answer this llm-wiki:file=mypage", session_id="sid-a"))
    assert "[llm-wiki:file]" in ctx_slug
    assert "FE-A path (wiki-query SKILL Step 3)" in ctx_slug
    assert "Target page name is `mypage` -> `wiki/derived/mypage.md`" in ctx_slug

    ctx_noslug = _ctx(_run(tmp_path, prompt="answer this llm-wiki:file", session_id="sid-b"))
    assert "[llm-wiki:file]" in ctx_noslug
    assert "FE-A path (wiki-query SKILL Step 3)" in ctx_noslug
    assert "No slug given: generate the page name from the answer content" in ctx_noslug


def test_skill_md_references_file_marker_tag():
    skill_md = _HOOK.resolve().parents[1] / "skills" / "wiki-query" / "SKILL.md"
    assert "[llm-wiki:file]" in skill_md.read_text(encoding="utf-8"), (
        "the wiki-query skill and the hook share this tag literal; changing one "
        "without the other breaks the filing path"
    )


def test_injection_gives_the_search_command_for_the_resolved_root(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, session_id="sid-a"))
    command = f'"{_HOOK.parents[1].as_posix()}/bin/llmwiki" search "{tmp_path.as_posix()}" --q'
    assert command in ctx, "the injection must carry the exact search command for the resolved root"
    for needle in ("relative", "Grep", "subagent", "read-grounding (implicit)"):
        assert needle in ctx, f"the injection must mention {needle!r}"


def test_off_plus_marker_reports_dropped(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, prompt="wiki:off please file this llm-wiki:file", session_id="sid-a"))
    assert "[wiki:off]" in ctx
    assert "DROPPED because wiki is OFF" in ctx
    assert "Re-send `wiki:on`" in ctx


_INERT_CONFIG_VARIANTS = [
    ("scoped", "implicit"),
    ("manual", "implicit"),
    ("always", "implicit"),
    ("scoped", "explicit"),
]


def _schema_with(activation_scope: str, read_grounding: str) -> str:
    return (
        "---\nconfig:\n"
        f"  activation_scope: {activation_scope}\n"
        f"  read_grounding: {read_grounding}\n"
        "---\n"
    )


@pytest.mark.parametrize("scope", ["cwd", "pj"])
@pytest.mark.parametrize("prompt", ["hello", "answer this llm-wiki:file=page-x"])
def test_inert_config_keys_do_not_change_hook_output(tmp_path, scope, prompt):
    if scope == "pj":
        proot = tmp_path / "roots"
        wiki = proot / "myproj" / "wiki"
        _make_wiki(wiki)
        _write_state(tmp_path, "myproj", name="sid-a.json")
        env = dict(os.environ, TASKFLOW_PROJECT_ROOTS=str(proot))
    else:
        wiki = tmp_path
        _make_wiki(wiki)
        env = None

    def ctx_for(config, sent=prompt):
        (wiki / "SCHEMA.md").write_text(_schema_with(*config), encoding="utf-8")
        return _ctx(_run(tmp_path, prompt=sent, session_id="sid-a", env=env))

    baseline = ctx_for(_INERT_CONFIG_VARIANTS[0])
    assert f"(scope: {scope})" in baseline, "the fixture must resolve in the intended scope"
    for config in _INERT_CONFIG_VARIANTS[1:]:
        assert ctx_for(config) == baseline, (
            f"config {config!r} changed the hook output; the keys are documented "
            "INERT in REFERENCE, docs/architecture.md and templates/SCHEMA.md; implementing "
            "either must update those and this test"
        )
    assert ctx_for(_INERT_CONFIG_VARIANTS[0], sent="wiki:off") != baseline, (
        "the comparison must be able to see a real difference: wiki:off changes the output"
    )


def _unmet(*checks):
    return [label for label, holds in checks if not holds]


def test_injection_carries_no_mark_line_and_the_subagent_sentence_hands_over_the_search_command(
        tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, session_id="sid-a"))
    parts = ctx.split("A subagent does not receive this context", 1)
    subagent_sentence = parts[1].split("\n", 1)[0] if len(parts) == 2 else ""
    unmet = _unmet(
        ("the injection has no [wiki-marks] line", "[wiki-marks]" not in ctx),
        ("the injection still carries the subagent sentence",
         bool(subagent_sentence)),
        ("the subagent sentence hands over the search command",
         "search command" in subagent_sentence),
    )
    assert not unmet, (
        "item marks are abolished, so the injection must not explain them and the "
        f"delegation sentence must name only the search command; unmet: {unmet}")


def test_filing_sentence_names_the_range_the_distillation_keeps(tmp_path):
    proot = tmp_path / "roots"
    _make_wiki(proot / "myproj" / "wiki")
    _write_state(tmp_path, "myproj", name="sid-a.json")
    env = dict(os.environ, TASKFLOW_PROJECT_ROOTS=str(proot))
    ctx = _ctx(_run(tmp_path, prompt="hello", session_id="sid-a", env=env))
    unmet = _unmet(
        ("the fixture resolves in the pj scope", "[wiki<->taskflow]" in ctx),
        ("the sentence says filing is the user's choice",
         "Filing is the user's choice." in ctx),
        ("the sentence names what is in place now and why",
         "what is in place now and why" in ctx),
        ("the sentence names what was found out and how it was checked",
         "what was found out and how it was checked" in ctx),
        ("the sentence names what happened in the subject and when",
         "what happened in the subject and when" in ctx),
        ("the sentence no longer names verified findings",
         "verified findings" not in ctx),
        ("the sentence no longer names reusable findings",
         "reusable findings" not in ctx),
    )
    assert not unmet, (
        "the filing text must name the same range the distillation keeps, and say 'in the "
        "subject' so the turn's own work is not read as something that happened; "
        f"unmet: {unmet}")


def test_filing_sentence_appears_in_cwd_scope_too(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, session_id="sid-a"))
    assert "(scope: cwd)" in ctx, "the fixture must resolve in the cwd scope"
    assert "Filing is the user's choice." in ctx, (
        "the filing sentence is for every scope, not only pj")
    assert "a one-line mention of `/wiki-file` lets the user decide" in ctx


def test_filing_sentence_is_absent_while_wiki_is_off(tmp_path):
    _make_wiki(tmp_path)
    ctx = _ctx(_run(tmp_path, prompt="wiki:off", session_id="sid-a"))
    assert "[wiki:off]" in ctx, "the fixture must be in the off state"
    assert "Filing is the user's choice." not in ctx, (
        "wiki:off suppresses the whole wiki-active block, the filing sentence included")
