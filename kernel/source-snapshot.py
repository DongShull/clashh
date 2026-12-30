#!/usr/bin/env python3
"""Record or verify a history-free, already-patched source export."""
import hashlib
import json
import sys
from pathlib import Path


def files(root):
    result = {}
    for path in sorted(root.rglob('*')):
        if '.git' in path.relative_to(root).parts:
            continue
        if path.is_symlink():
            raise ValueError(f'Unexpected symlink: {path.relative_to(root)}')
        if path.is_file():
            result[path.relative_to(root).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


if len(sys.argv) != 5 or sys.argv[1] not in ('record', 'verify'):
    raise SystemExit('Usage: source-snapshot.py record|verify CORE COMMIT MANIFEST')
mode, core, commit, manifest = sys.argv[1:]
root, target = Path(core).resolve(), Path(manifest)
if not (root / 'go.mod').is_file() or not (root / 'constant/provider_cache.go').is_file() or not (root / 'tunnel/statistic/request_notify.go').is_file():
    raise SystemExit('Missing patched source files')
actual = {'commit': commit, 'files': files(root)}
if mode == 'record':
    target.write_text(json.dumps(actual, sort_keys=True, indent=2) + '\n')
else:
    if not target.is_file() or json.loads(target.read_text()) != actual:
        raise SystemExit('Exported kernel source snapshot does not match manifest')
    print('Verified exported kernel source snapshot:', commit)
