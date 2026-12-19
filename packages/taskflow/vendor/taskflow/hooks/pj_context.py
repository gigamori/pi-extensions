"""
Shared recognition of `pj:<project>` / `norouter` in a prompt, and the
frontmatter split used on a project's rules.md.

Import-only module: it reads no stdin and has no side effects at import, so
both session_init.py and child_context.py can use one rule.
"""
import re

PJ_PARSE_WINDOW = 500  # chars; pj: and norouter are only recognized within this prefix


def parse_prompt(prompt):
  """Return (norouter, project, discovery) for the first PJ_PARSE_WINDOW chars.

  norouter:  True when the `norouter` token is present.
  project:   None when there is no `pj:<name>`; '' for `pj:none`; else the name.
  discovery: True for `pj:?`.
  """
  head = prompt[:PJ_PARSE_WINDOW]
  norouter = bool(re.search(r'(?:^|\s)norouter(?:\s|$)', head))
  project = None
  discovery = False
  pj_match = re.search(r'(?:^|\s)pj:([\w-]+|\?)', head)
  if pj_match:
    val = pj_match.group(1)
    if val == '?':
      discovery = True
    else:
      project = '' if val == 'none' else val
  return norouter, project, discovery


def split_frontmatter(text):
  """Split a leading `---` ... `---` YAML-ish block from `text`.

  Returns (frontmatter_dict, body). Only simple top-level `key: value` lines are
  parsed (no nesting). If no well-formed frontmatter is present, returns
  ({}, text) unchanged. Used to read per-project rules.md settings and to strip
  the frontmatter from the injected body.
  """
  if not text.startswith('---'):
    return {}, text
  lines = text.split('\n')
  end = None
  for i in range(1, len(lines)):
    if lines[i].strip() == '---':
      end = i
      break
  if end is None:
    return {}, text
  fm = {}
  for line in lines[1:end]:
    if ':' in line and not line.lstrip().startswith('#'):
      k, _, v = line.partition(':')
      fm[k.strip()] = v.strip()
  return fm, '\n'.join(lines[end + 1:])
