#!/usr/bin/env python3
"""
UserPromptSubmit-shaped hook for child sessions: read `pj:<project>` from the
leading PJ_PARSE_WINDOW characters of the prompt and inject that project's
index.md and rules.md as reference.

Stateless: reads and writes nothing under `_projects/_state/`. The injected text
depends only on the prompt and the files under `_projects/<project>/`.

Not registered in hooks.json. A Pi child-ledger adapter calls it on
`before_agent_start`; no Claude Code event reaches it.

stdin:  JSON with `prompt` and `cwd` (nothing else is read).
stdout: `{"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
         "additionalContext": "..."}}` when injecting, `{}` otherwise.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from touched_capture import _find_state_root  # noqa: E402
from pj_context import parse_prompt, split_frontmatter  # noqa: E402
from readonly import READONLY_NOTICE, is_readonly  # noqa: E402


def read_text(path):
  try:
    with open(path, 'r', encoding='utf-8') as f:
      return f.read()
  except OSError:
    return None


def build_context(prompt, cwd):
  norouter, project, discovery = parse_prompt(prompt)
  if norouter or discovery or not project:
    return ''
  root = _find_state_root(cwd) or cwd
  progress_root = os.path.join(root, '_projects')
  if not os.path.isdir(progress_root):
    return ''
  project_dir = os.path.join(progress_root, project)
  if not os.path.isdir(project_dir):
    return (
      f'[Project Context] pj:{project} names no project under _projects/; '
      f'no project context was loaded.'
    )

  index_raw = read_text(os.path.join(project_dir, 'index.md'))
  rules_raw = read_text(os.path.join(project_dir, 'rules.md'))
  if index_raw is None and rules_raw is None:
    return ''

  # Read-only mode (readonly.py) drops the "unless your task asks" licence and
  # carries the read-only notice instead.
  ownership = (
    'The parent session owns the project\'s tasks, progress and notes; leave '
    'them alone unless your task asks. '
  ) if not is_readonly() else ''
  parts = [
    f'[Project Context: {project}] This session\'s prompt names the taskflow '
    f'project {project}. The index and rules below are reference for your task. '
    f'{ownership}Where a rule conflicts with your task, '
    f'follow the rule and report the conflict in your result. A mode contract '
    f'in your prompt still governs the actions it covers.'
  ]
  if is_readonly():
    parts.append(READONLY_NOTICE)
  if index_raw is not None:
    parts.append(f'[Project Index: {project}]\n{index_raw}')
  if rules_raw is not None:
    _, rules_body = split_frontmatter(rules_raw)
    parts.append(
      f'[Project Rules: {project}] Follow these rules in this task; re-open '
      f'`_projects/{project}/rules.md` when an action touches one.\n'
      f'{rules_body.strip(chr(10))}'
    )
  return '\n\n'.join(parts)


def main():
  try:
    data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
  except Exception:
    data = None
  if not isinstance(data, dict):
    result = {}
  else:
    prompt = data.get('prompt', '')
    cwd = data.get('cwd') or os.getcwd()
    context = build_context(prompt if isinstance(prompt, str) else '', cwd)
    if context:
      result = {
        'hookSpecificOutput': {
          'hookEventName': 'UserPromptSubmit',
          'additionalContext': context,
        }
      }
    else:
      result = {}
  sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf-8'))
  sys.stdout.buffer.write(b'\n')
  return 0


if __name__ == '__main__':
  sys.exit(main())
