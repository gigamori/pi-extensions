#!/usr/bin/env python3
"""
PostToolUse hook: Auto-rebuild progress.md table after task file changes.

Triggers when Write or Edit targets a file under _projects/<project>/tasks/,
or when a Bash command references such a path (e.g. the `mv` used by
/progress start / approve / unstart — a rename alone never fires Write|Edit,
which left progress.md stale until the next in-place file edit).
Runs rebuild_progress.py to regenerate the table region in progress.md.
"""
import json, sys, os, re, subprocess

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from readonly import is_readonly  # noqa: E402

# Rebuilding writes progress.md; read-only mode does nothing.
if is_readonly():
    sys.exit(0)

try:
    data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
except Exception:
    sys.exit(0)

tool_input = data.get('tool_input', {})

TASKS_SEG = r'/tasks/(?:0_todo|1_in_progress|2_done)/'
# Git-Bash/MSYS mounts C:\ as /c/; os.path.isdir under native Windows Python
# does not resolve that convention (no drive letter). Windows only — a real
# /c/... root is a legitimate absolute path on POSIX.
_DRIVE_RE = re.compile(r'^/([A-Za-z])(?=/)')


def to_native(p):
    if os.name == 'nt':
        return _DRIVE_RE.sub(lambda m: m.group(1) + ':', p)
    return p


def dirs_from_file_path(file_path):
    """Write|Edit: file_path IS the path — slice the project dir prefix."""
    normalized = to_native(file_path.replace('\\', '/'))
    m = re.search(r'_projects/([^/]+)' + TASKS_SEG, normalized)
    if not m:
        return []
    prefix_end = m.start() + len('_projects/') + len(m.group(1))
    return [os.path.normpath(normalized[:prefix_end])]


def dirs_from_command(command):
    """Bash: scan the command string for task-path references (best effort;
    quoted paths containing spaces are skipped — the /progress skill also
    runs an explicit rebuild after every transition)."""
    normalized = command.replace('\\', '/')
    dirs = []
    for m in re.finditer(r'[^\s"\']*_projects/[^/\s"\']+(?=' + TASKS_SEG + r')',
                         normalized):
        d = os.path.normpath(to_native(m.group(0)))
        if d not in dirs:
            dirs.append(d)
    return dirs


file_path = tool_input.get('file_path', '')
if file_path:
    candidate_dirs = dirs_from_file_path(file_path)
    from_bash = False
else:
    command = tool_input.get('command', '')
    candidate_dirs = dirs_from_command(command) if command else []
    from_bash = True

project_dirs = [d for d in candidate_dirs if os.path.isdir(d)]
if not project_dirs:
    if candidate_dirs:
        # A task-path reference was found but none resolved to a real
        # directory — a silently stale progress.md is exactly the defect
        # class this hook exists to prevent (see the rebuild loop below).
        session_id = data.get('session_id', '')
        # 12-char session id tail tag (spec 04-spec.md §1)
        session_tag = f" session={session_id.replace('-', '')[-12:]}" if session_id else ""
        output = {
            "hookSpecificOutput": {
                "hookEventName": "PostToolUse",
                "additionalContext": (
                    f"[auto-rebuild]{session_tag} unresolved: "
                    + " | ".join(candidate_dirs)
                ),
            }
        }
        sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode('utf-8'))
        sys.stdout.buffer.write(b'\n')
    sys.exit(0)

# Locate rebuild_progress.py relative to this hook
script = os.path.join(os.path.dirname(__file__), '..', 'scripts', 'rebuild_progress.py')
script = os.path.normpath(script)

if not os.path.isfile(script):
    sys.exit(0)

outputs = []
for project_dir in project_dirs:
    try:
        result = subprocess.run(
            ['uv', 'run', '--no-project', script, project_dir],
            capture_output=True, text=True, encoding='utf-8', timeout=15,
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        # Rebuild failures must be visible — a silently stale progress.md is
        # exactly the defect class this hook exists to prevent.
        outputs.append(f"FAILED {project_dir}: {type(e).__name__}")
        continue
    if result.returncode != 0:
        err_lines = (result.stderr or '').strip().splitlines()
        err_head = f" {err_lines[-1]}" if err_lines else ""
        outputs.append(f"FAILED {project_dir}: rc={result.returncode}{err_head}")
        continue
    out = result.stdout.strip()
    if not out:
        continue
    # Bash triggers fire on ANY command that mentions a task path (cat/ls/
    # grep included) — suppress the no-op "unchanged" ack there to avoid
    # recurring context noise. Write|Edit keeps it as a hook-ran ack.
    if from_bash and out.startswith('unchanged'):
        continue
    outputs.append(out)

if outputs:
    session_id = data.get('session_id', '')
    # 12-char session id tail tag (spec 04-spec.md §1)
    session_tag = f" session={session_id.replace('-', '')[-12:]}" if session_id else ""
    output = {
        "hookSpecificOutput": {
            "hookEventName": "PostToolUse",
            "additionalContext": f"[auto-rebuild]{session_tag} " + " | ".join(outputs)
        }
    }
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode('utf-8'))
    sys.stdout.buffer.write(b'\n')

sys.exit(0)
