import json
import re

import pytest

from txn_support import txn_of
from llmwiki.ingest import ingest_driver as drv


def _init_wiki(tmp_path):
    (tmp_path / ".llmwiki").write_text("version: 1\nschema: SCHEMA.md\n",
                                       encoding="utf-8")
    (tmp_path / "SCHEMA.md").write_text("---\nconfig: {}\n---\n# SCHEMA\n",
                                        encoding="utf-8")


def _write_state(state_dir, sid, project):
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / f"{sid}.json").write_text(
        json.dumps({"project": project, "origin": "cc"}), encoding="utf-8")


def _sid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def test_pj_filter_selects_matching_project_stems(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "llm-wiki")
    _write_state(state_dir, _sid(2), "llm-wiki")
    _write_state(state_dir, _sid(3), "some-other-project")
    _write_state(state_dir, _sid(4), "")

    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj="llm-wiki")
    assert out["scope"] == "pj"
    assert out["sids"] == [_sid(1), _sid(2)]
    assert out["pattern"].endswith("*.json")


def test_pj_zero_match_is_error(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, "sid-a", "project-a")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), pj="__no_such_project__")
    assert "zero sessions" in str(ei.value)


def test_pj_skips_malformed_state_file(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    state_dir.mkdir(parents=True, exist_ok=True)
    _write_state(state_dir, _sid(1), "p")
    (state_dir / f"{_sid(2)}.json").write_text("{ not valid json", encoding="utf-8")

    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj="p")
    assert out["sids"] == [_sid(1)]


def test_cwd_ground_truth_resolves_running_session_dir(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    cc_dir = tmp_path / "cc-project"
    cc_dir.mkdir()
    (cc_dir / "sidX.jsonl").write_text("{}\n", encoding="utf-8")
    (cc_dir / "sidY.jsonl").write_text("{}\n", encoding="utf-8")
    (cc_dir / "agent-child.jsonl").write_text("{}\n", encoding="utf-8")
    (cc_dir / "journal.jsonl").write_text("{}\n", encoding="utf-8")

    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session",
                        lambda: cc_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj=None)
    assert out["scope"] == "cwd"
    assert out["sids"] == ["sidX", "sidY"]
    assert out["pattern"] == str(cc_dir)


def test_cwd_falls_back_to_slug_dir_when_running_session_unresolved(
        tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    cc_dir = tmp_path / "slug-dir"
    cc_dir.mkdir()
    (cc_dir / "sidZ.jsonl").write_text("{}\n", encoding="utf-8")

    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", lambda: None)
    monkeypatch.setattr(drv, "_cc_project_dir_from_cwd", lambda cwd=None: cc_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj=None)
    assert out["scope"] == "cwd"
    assert out["sids"] == ["sidZ"]


def test_cwd_unresolvable_is_error(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", lambda: None)
    monkeypatch.setattr(drv, "_cc_project_dir_from_cwd", lambda cwd=None: None)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), pj=None)
    assert "could not resolve the CC project dir" in str(ei.value)


def test_cwd_dir_with_zero_sessions_is_error(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    cc_dir = tmp_path / "empty-cc"
    cc_dir.mkdir()
    (cc_dir / "agent-only.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", lambda: cc_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), pj=None)
    assert "zero sessions" in str(ei.value)


def test_non_wiki_root_is_error(tmp_path):
    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), pj="anything")
    assert "not a wiki root" in str(ei.value)


def test_order_sids_by_started_ts_ascending(monkeypatch):
    import datetime as _dt

    class _FakeCon:
        def __init__(self, rows):
            self._rows = rows

        def execute(self, sql, params=None):
            if sql.strip().upper().startswith("SELECT"):
                self._is_select = True
            else:
                self._is_select = False
            return self

        def fetchall(self):
            return self._rows

    rows = [
        ("sid-late", _dt.datetime(2026, 7, 2, 15, 0, 0)),
        ("sid-early", _dt.datetime(2026, 6, 25, 9, 0, 0)),
        ("sid-mid", _dt.datetime(2026, 6, 30, 12, 0, 0)),
    ]

    class _FakeDuckdb:
        @staticmethod
        def connect():
            return _FakeCon(rows)

    monkeypatch.setitem(
        __import__("sys").modules, "duckdb", _FakeDuckdb)
    ordered = drv._order_sids_by_started_ts(
        ["sid-late", "sid-early", "sid-mid", "sid-none"])
    assert ordered == ["sid-early", "sid-mid", "sid-late", "sid-none"], (
        "a sid with no start timestamp sorts last but is still returned"
    )


def test_cc_path_sid_arg_over_env_call_arity(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    calls = []

    def _capture(*args):
        calls.append(args)
        return None

    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", _capture)
    cc_dir = tmp_path / "cc-project"
    cc_dir.mkdir()
    (cc_dir / "sidX.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_project_dir_from_cwd", lambda cwd=None: cc_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    drv.session_plan(str(tmp_path), pj=None)
    assert calls[-1] == ()

    drv.session_plan(str(tmp_path), pj=None, sid="EXPLICIT_SID")
    assert calls[-1] == ("EXPLICIT_SID",)


def _pi_msg(entry_id, parent_id, role, ts, text):
    return {
        "type": "message", "id": entry_id, "parentId": parent_id,
        "timestamp": ts,
        "message": {"role": role, "content": [{"type": "text", "text": text}]},
    }


def _write_pi_session(session_dir, sid, ts_prefix, cwd="/synthetic/cwd"):
    session_dir.mkdir(parents=True, exist_ok=True)
    path = session_dir / f"{ts_prefix}_{sid}.jsonl"
    header = {"type": "session", "version": 1, "id": sid, "cwd": cwd}
    entry = _pi_msg("e1", None, "user", "2026-07-02T09:00:00.000Z", "hi")
    path.write_text(
        "\n".join(json.dumps(l) for l in (header, entry)) + "\n",
        encoding="utf-8")
    return path


def _use_pi_agent_dir(tmp_path, monkeypatch):
    from llmwiki.ingest import pi_log_project
    agent_dir = tmp_path / "agentdir"
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(agent_dir))
    return pi_log_project._session_dir()


def test_pi_cwd_sid_primary_resolves_running_session_dir(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    sessions_dir = _use_pi_agent_dir(tmp_path, monkeypatch)
    proj_dir = sessions_dir / "--proj--"
    sid_target = "10000000-0000-0000-0000-000000000001"
    _write_pi_session(proj_dir, sid_target, "2026-07-02T09-00-00-000Z")

    out = drv.session_plan(str(tmp_path), kind="fe_pi_log", sid=sid_target)
    assert out["scope"] == "cwd"
    assert out["sids"] == [sid_target]
    assert out["pattern"] == str(proj_dir)
    assert out["filtered_out"] == 0


def test_pi_cwd_sid_not_found_falls_back_to_cwd_dir(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    from llmwiki.ingest import pi_log_project
    _use_pi_agent_dir(tmp_path, monkeypatch)
    fallback_dir = tmp_path / "fallback-dir"
    sid_fallback = "20000000-0000-0000-0000-000000000002"
    _write_pi_session(fallback_dir, sid_fallback, "2026-07-02T10-00-00-000Z")
    monkeypatch.setattr(pi_log_project, "session_dir_for_cwd",
                        lambda cwd: fallback_dir)

    out = drv.session_plan(str(tmp_path), kind="fe_pi_log", sid="no-such-sid")
    assert out["scope"] == "cwd"
    assert out["sids"] == [sid_fallback]
    assert out["pattern"] == str(fallback_dir)


def test_pi_cwd_zero_match_is_fail_closed_error(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    from llmwiki.ingest import pi_log_project
    _use_pi_agent_dir(tmp_path, monkeypatch)
    empty_dir = tmp_path / "empty-session-dir"
    empty_dir.mkdir()
    monkeypatch.setattr(pi_log_project, "session_dir_for_cwd",
                        lambda cwd: empty_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), kind="fe_pi_log")
    assert "session-plan" in str(ei.value) or "pi session dir" in str(ei.value)


def test_pi_pj_locality_filter_and_filtered_out(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "p")
    _write_state(state_dir, _sid(2), "p")
    _write_state(state_dir, _sid(3), "p")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    sessions_dir = _use_pi_agent_dir(tmp_path, monkeypatch)
    proj_dir = sessions_dir / "--proj--"
    _write_pi_session(proj_dir, _sid(2), "2026-07-02T12-00-00-000Z")
    _write_pi_session(proj_dir, _sid(1), "2026-07-02T09-00-00-000Z")

    out = drv.session_plan(str(tmp_path), pj="p", kind="fe_pi_log")
    assert out["scope"] == "pj"
    assert out["sids"] == [_sid(1), _sid(2)], (
        "a state file may name a sid belonging to another harness; it is excluded "
        "and counted in filtered_out, never silently dropped"
    )
    assert out["filtered_out"] == 1


def test_current_sid_env_is_the_real_cc_env_var_name():
    assert drv._CURRENT_SID_ENV == "CLAUDE_CODE_SESSION_ID"


def test_running_session_dir_reads_the_fixed_env_var(tmp_path, monkeypatch):
    cc_dir = tmp_path / "cc-project"
    cc_dir.mkdir()
    sid = "env-resolved-sid"
    (cc_dir / f"{sid}.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_projects_roots", lambda: [tmp_path])
    monkeypatch.delenv("CLAUDE_SESSION_ID", raising=False)
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", sid)

    resolved = drv._cc_project_dir_from_running_session()
    assert resolved == cc_dir


def test_running_session_dir_falls_through_to_the_second_root(tmp_path, monkeypatch):
    env_root, default_root = tmp_path / "env", tmp_path / "default"
    env_root.mkdir()
    cc_dir = default_root / "cc-project"
    cc_dir.mkdir(parents=True)
    sid = "only-in-default"
    (cc_dir / f"{sid}.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_projects_roots", lambda: [env_root, default_root])
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", sid)

    assert drv._cc_project_dir_from_running_session() == cc_dir


def test_running_session_dir_prefers_the_env_universe_on_collision(tmp_path, monkeypatch):
    env_root, default_root = tmp_path / "env", tmp_path / "default"
    sid = "in-both"
    env_dir = env_root / "cc-project"
    default_dir = default_root / "cc-project"
    for d in (env_dir, default_dir):
        d.mkdir(parents=True)
        (d / f"{sid}.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_projects_roots", lambda: [env_root, default_root])
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", sid)

    assert drv._cc_project_dir_from_running_session() == env_dir


def test_cwd_fallback_scans_every_root_env_first(tmp_path, monkeypatch):
    env_root, default_root = tmp_path / "env", tmp_path / "default"
    workspace = tmp_path / "ws"
    workspace.mkdir()
    slug = re.sub(r"[\\/:]", "-", str(workspace.resolve()))
    env_root.mkdir()
    (default_root / slug).mkdir(parents=True)
    monkeypatch.setattr(drv, "_cc_projects_roots", lambda: [env_root, default_root])

    assert drv._cc_project_dir_from_cwd(workspace) == default_root / slug

    (env_root / slug).mkdir()
    assert drv._cc_project_dir_from_cwd(workspace) == env_root / slug


def test_explicit_workspace_flag_unions_all_state_sids_no_project_filter(
        tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "project-a")
    _write_state(state_dir, _sid(3), "project-b")
    _write_state(state_dir, _sid(2), "project-a")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), workspace=True)
    assert out["scope"] == "workspace"
    assert out["sids"] == [_sid(1), _sid(2), _sid(3)]
    assert out["pattern"].endswith("*.json")


def _write_kanban_port(state_dir):
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "kanban-port-1a2b3c4d.json").write_text(
        json.dumps({"key": "k", "port": 17329, "pid": 1}), encoding="utf-8")


def test_ws_skips_foreign_json(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "proj-x")
    _write_state(state_dir, _sid(2), "proj-y")
    _write_kanban_port(state_dir)
    _write_state(state_dir, "test-sid-0001", "proj-x")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), workspace=True)
    assert out["sids"] == [_sid(1), _sid(2)], (
        "only session state files (36-character stems) are sessions; other JSON "
        "in the state dir must not become a sid"
    )


def test_pj_skips_foreign_json(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "p")
    _write_state(state_dir, "test-sid-0001", "p")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj="p")
    assert out["sids"] == [_sid(1)], (
        "a non-session JSON carrying the same project must not become a sid"
    )


def test_explicit_workspace_zero_state_files_is_error(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), workspace=True)
    assert "workspace" in str(ei.value)


def test_no_args_scope_workspace_matches_explicit_workspace(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "proj-x")
    _write_state(state_dir, _sid(2), "proj-y")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), scope="workspace")
    assert out["scope"] == "workspace"
    assert out["sids"] == [_sid(1), _sid(2)]


def test_no_args_scope_cwd_default_unchanged_when_scope_omitted(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    cc_dir = tmp_path / "cc-project"
    cc_dir.mkdir()
    (cc_dir / "sidQ.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", lambda: cc_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path))
    assert out["scope"] == "cwd"
    assert out["sids"] == ["sidQ"]


def test_no_args_scope_cwd_explicit_same_as_omitted(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    cc_dir = tmp_path / "cc-project"
    cc_dir.mkdir()
    (cc_dir / "sidR.jsonl").write_text("{}\n", encoding="utf-8")
    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", lambda: cc_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), scope="cwd")
    assert out["scope"] == "cwd"
    assert out["sids"] == ["sidR"]


def test_no_args_scope_pj_resolves_active_project_via_sid(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "active-proj")
    _write_state(state_dir, _sid(2), "active-proj")
    _write_state(state_dir, _sid(3), "active-proj")
    _write_state(state_dir, _sid(4), "other-proj")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), scope="pj", sid=_sid(1))
    assert out["scope"] == "pj"
    assert out["sids"] == [_sid(1), _sid(2), _sid(3)]


def test_no_args_scope_prompt_same_resolution_as_pj_provisional(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "active-proj")
    _write_state(state_dir, _sid(2), "active-proj")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), scope="prompt", sid=_sid(1))
    assert out["scope"] == "pj"
    assert out["sids"] == [_sid(1), _sid(2)]


def test_no_args_scope_pj_fails_closed_without_active_project(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    def _boom():
        raise AssertionError("no-args scope=pj must not consult the cwd path")
    monkeypatch.setattr(drv, "_cc_project_dir_from_running_session", _boom)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), scope="pj", sid="no-such-sid")
    assert "--pj" in str(ei.value)


def test_no_args_scope_pj_no_sid_fails_closed(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, "some-other-sid", "some-proj")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), scope="prompt")
    assert "--pj" in str(ei.value)


def test_no_args_scope_pj_empty_project_fails_closed(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, "sid-e", "")
    _write_state(state_dir, "sid-other", "some-other-project")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), scope="pj", sid="sid-e")
    assert "--pj" in str(ei.value)


def test_no_args_scope_pj_missing_project_key_fails_closed(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "sid-k.json").write_text(json.dumps({"origin": "cc"}), encoding="utf-8")
    _write_state(state_dir, "sid-other", "some-other-project")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)

    with pytest.raises(drv.DriverError) as ei:
        drv.session_plan(str(tmp_path), scope="pj", sid="sid-k")
    assert "--pj" in str(ei.value)


def test_explicit_workspace_wins_over_scope_param(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "any-proj")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), workspace=True, scope="cwd")
    assert out["scope"] == "workspace"
    assert out["sids"] == [_sid(1)]


def test_explicit_pj_wins_over_scope_param(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    state_dir = tmp_path / "_state"
    _write_state(state_dir, _sid(1), "target-proj")
    _write_state(state_dir, _sid(2), "other-proj")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))

    out = drv.session_plan(str(tmp_path), pj="target-proj", scope="workspace")
    assert out["scope"] == "pj"
    assert out["sids"] == [_sid(1)]


def test_pi_ts_ascending_order_cwd_path(tmp_path, monkeypatch):
    _init_wiki(tmp_path)
    sessions_dir = _use_pi_agent_dir(tmp_path, monkeypatch)
    proj_dir = sessions_dir / "--proj--"
    sid_late = "30000000-0000-0000-0000-000000000003"
    sid_early = "40000000-0000-0000-0000-000000000004"
    _write_pi_session(proj_dir, sid_late, "2026-07-02T15-00-00-000Z")
    _write_pi_session(proj_dir, sid_early, "2026-07-02T09-00-00-000Z")

    out = drv.session_plan(str(tmp_path), kind="fe_pi_log", sid=sid_early)
    assert out["scope"] == "cwd"
    assert out["sids"] == [sid_early, sid_late]


def _write_mode_plan_root(tmp_path, monkeypatch, kind):
    root = tmp_path / "wiki-root"
    root.mkdir()
    _init_wiki(root)
    page = root / "wiki" / "derived" / "existing.md"
    page.parent.mkdir(parents=True)
    page.write_text("# 既存の記事\n\n𠮷の記録\n", encoding="utf-8")
    state_dir = tmp_path / "state"
    for n in (1, 2, 3):
        _write_state(state_dir, _sid(n), "p")
    monkeypatch.setattr(drv, "_state_dir", lambda cwd=None: state_dir)
    monkeypatch.setattr(drv, "_order_sids_by_started_ts", lambda sids: sorted(sids))
    if kind == "fe_pi_log":
        sessions_dir = _use_pi_agent_dir(tmp_path, monkeypatch)
        _write_pi_session(sessions_dir / "--proj--", _sid(2),
                          "2026-07-02T12-00-00-000Z")
        _write_pi_session(sessions_dir / "--proj--", _sid(1),
                          "2026-07-02T09-00-00-000Z")
    return root, str(state_dir / "*.json")


def _wiki_snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() if p.is_file() else None
            for p in root.rglob("*")}


@pytest.mark.parametrize("kind", ["auto", "fe_pi_log"])
@pytest.mark.parametrize("schema_rel,text,expected", [
    ("SCHEMA.md", "---\ntitle: schema\n---\n# SCHEMA\n", "explicit"),
    ("SCHEMA.md", "---\nconfig:\n  write_mode:  # use default\n---\n", "explicit"),
    ("SCHEMA.md", "---\nconfig:\n  write_mode: explicit\n---\n", "explicit"),
    ("SCHEMA.md", "---\nconfig:\n  write_mode: implicit # explicit|implicit\n---\n", "implicit"),
    ("custom-schema.md", "---\nconfig:\n  write_mode: implicit\n---\n", "implicit"),
    ("SCHEMA.md", "---\nconfig:\n  write_mode: unrecognized\n---\n", "unrecognized"),
], ids=["missing-config", "empty-value", "explicit", "commented-implicit",
        "custom-schema", "unknown-value"])
def test_session_plan_reports_read_only_write_mode(
        tmp_path, monkeypatch, capsys, kind, schema_rel, text, expected):
    root, pattern = _write_mode_plan_root(tmp_path, monkeypatch, kind)
    (root / ".llmwiki").write_text(f"version: 1\nschema: {schema_rel}\n", encoding="utf-8")
    (root / schema_rel).write_text(text, encoding="utf-8")
    before = _wiki_snapshot(root)
    expected_out = {
        "sids": [_sid(1), _sid(2)] if kind == "fe_pi_log" else [_sid(1), _sid(2), _sid(3)],
        "scope": "pj", "pattern": pattern,
        "filtered_out": 1 if kind == "fe_pi_log" else 0,
        "write_mode": expected,
    }
    out = drv.session_plan(str(root), pj="p", kind=kind)
    assert out == expected_out, "confirmation needs the code-resolved value before begin"
    assert _wiki_snapshot(root) == before, "session-plan must not create transaction or wiki state"
    rc = drv.main(["session-plan", str(root), "--pj=p", f"--kind={kind}"])
    captured = capsys.readouterr()
    assert rc == 0 and captured.err == ""
    assert json.loads(captured.out) == expected_out
    assert _wiki_snapshot(root) == before
    assert (root / "wiki/derived/existing.md").read_text(encoding="utf-8") == "# 既存の記事\n\n𠮷の記録\n"


@pytest.mark.parametrize("kind", ["auto", "fe_pi_log"])
@pytest.mark.parametrize("failure", ["missing", "directory", "invalid-utf8", "permission"])
def test_session_plan_schema_failure_is_operational_without_writes(
        tmp_path, monkeypatch, capsys, kind, failure):
    from pathlib import Path

    root, _ = _write_mode_plan_root(tmp_path, monkeypatch, kind)
    schema = root / "SCHEMA.md"
    if failure in ("missing", "directory"):
        schema.unlink()
        if failure == "directory":
            schema.mkdir()
    elif failure == "invalid-utf8":
        schema.write_bytes(b"\xff\xfeinvalid schema")
    else:
        read_text = Path.read_text

        def _deny_schema(path, *args, **kwargs):
            if path == schema:
                raise PermissionError("schema access denied")
            return read_text(path, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", _deny_schema)
    before = _wiki_snapshot(root)
    rc = drv.main(["session-plan", str(root), "--pj=p", f"--kind={kind}"])
    captured = capsys.readouterr()
    assert rc == 3, "unreadable schema must not masquerade as a resolved explicit value"
    assert captured.out == ""
    assert "session-plan: schema not readable" in captured.err
    assert str(schema) in captured.err
    assert "Traceback" not in captured.err
    assert _wiki_snapshot(root) == before, "a schema failure must leave the wiki untouched"


@pytest.mark.parametrize("configured,override,expected", [
    ("implicit", "explicit", "explicit"),
    ("explicit", "implicit", "implicit"),
    ("unrecognized", None, "unrecognized"),
])
def test_session_plan_does_not_apply_the_begin_override(
        tmp_path, monkeypatch, configured, override, expected):
    root, _ = _write_mode_plan_root(tmp_path, monkeypatch, "auto")
    (root / "SCHEMA.md").write_text(
        f"---\nconfig:\n  write_mode: {configured}\n---\n", encoding="utf-8")
    planned = drv.session_plan(str(root), pj="p")
    assert planned["write_mode"] == configured
    source = tmp_path / "source.txt"
    source.write_text("document body", encoding="utf-8")
    begun = drv.begin(str(root), str(source), kind="fe_b", write_mode=override,
                      out_dir=str(tmp_path / "output"))
    try:
        tier = "prompt" if override else "wiki"
        assert f"[wiki] write_mode = {expected} ({tier})" in begun["declaration"]
        resolved = drv.config_resolver.resolve_all(
            {}, {"write_mode": planned["write_mode"]})
        assert drv.config_resolver.write_mode_skips_confirmation(resolved) == (configured == "implicit")
    finally:
        drv.finish(str(root), "fail", txn=txn_of(str(root)))


def test_session_plan_value_does_not_reserve_the_begin_configuration(tmp_path, monkeypatch):
    root, _ = _write_mode_plan_root(tmp_path, monkeypatch, "auto")
    schema = root / "SCHEMA.md"
    schema.write_text("---\nconfig:\n  write_mode: implicit\n---\n", encoding="utf-8")
    planned = drv.session_plan(str(root), pj="p")
    assert planned["write_mode"] == "implicit"
    schema.write_text("---\nconfig:\n  write_mode: explicit\n---\n", encoding="utf-8")
    source = tmp_path / "source.txt"
    source.write_text("document body", encoding="utf-8")
    begun = drv.begin(str(root), str(source), kind="fe_b",
                      out_dir=str(tmp_path / "output"))
    try:
        assert "[wiki] write_mode = explicit (wiki)" in begun["declaration"]
        assert planned["write_mode"] == "implicit", "a read-time value is not a reservation"
    finally:
        drv.finish(str(root), "fail", txn=txn_of(str(root)))
