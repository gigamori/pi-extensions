import json
import os
import sys

hooks_dir, project_root, task_path = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, hooks_dir)

from note_links import (
    build_reverse_index,
    is_contained_note_rel,
    is_note_deliverable,
    parse_note_links,
    resolve_note_owner,
)

with open(task_path, "r", encoding="utf-8") as f:
    content = f.read()

note_rels = parse_note_links(content)
reverse_index = build_reverse_index(project_root)
state_dir = os.path.join(os.path.dirname(project_root), "_state")
touched_sidecar_exists = os.path.isdir(state_dir) and any(
    name.endswith(".touched") for name in os.listdir(state_dir)
)

result = {
    "note_rels": note_rels,
    "is_note_deliverable": [is_note_deliverable(rel) for rel in note_rels],
    "is_contained_note_rel": [is_contained_note_rel(rel) for rel in note_rels],
    "reverse_index": reverse_index,
    "owners": [resolve_note_owner(rel, project_root, reverse_index) for rel in note_rels],
    "touched_sidecar_exists": touched_sidecar_exists,
}
print(json.dumps(result))
