import json
import uuid
from pathlib import Path

SIDECAR = ".llmwiki.txn"


def txn_of(root):
    path = Path(root) / SIDECAR
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8")).get("lock_token")


def stage1_file(root, proposal):
    data = proposal if isinstance(proposal, dict) else {"touched": list(proposal)}
    path = Path(root).parent / f"stage1-{uuid.uuid4().hex}.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    return str(path)
