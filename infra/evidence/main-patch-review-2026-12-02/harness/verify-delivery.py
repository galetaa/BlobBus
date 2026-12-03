#!/usr/bin/env python3
"""Verify the final document delivery without changing the frozen code-test summary."""
import datetime
import hashlib
import json
from pathlib import Path
import subprocess
import time

ROOT = Path(__file__).resolve().parents[4]
OUT = ROOT / 'coursework/evidence/main-delivery-2026-12-02'


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    commands = [
        ('docs-build', ['pnpm', 'docs:build']),
        ('docs-check', ['pnpm', 'docs:check']),
        ('course-integrity', ['pnpm', 'course:check', '--integrity-only', '--json']),
        ('frozen-protocol', ['sha256sum', '--check', 'apps/benchmark-runner/protocol/SHA256SUMS']),
        ('diff-whitespace', ['git', 'diff', '--check']),
    ]
    runs = []
    for name, command in commands:
        log = OUT / (name + '.log')
        if log.exists():
            raise SystemExit(f'refusing to overwrite: {log}')
        before = now()
        started = time.monotonic()
        with log.open('wb') as stream:
            result = subprocess.run(command, cwd=ROOT, stdout=stream, stderr=subprocess.STDOUT, check=False)
        entry = {'name': name, 'command': command, 'startedAt': before, 'finishedAt': now(),
                 'elapsedSeconds': round(time.monotonic() - started, 3),
                 'exitCode': result.returncode, 'status': 'PASS' if result.returncode == 0 else 'FAIL',
                 'log': log.name, 'logSha256': hashlib.sha256(log.read_bytes()).hexdigest()}
        runs.append(entry)
        (OUT / 'checks.json').write_text(json.dumps({'status': 'RUNNING', 'runs': runs}, ensure_ascii=False, indent=2) + '\n')
        if result.returncode != 0:
            raise SystemExit(f'failed {name}; see {log}')
    manifest = ROOT / 'coursework/evidence/deliverables-2026-12-02.json'
    (OUT / 'checks.json').write_text(json.dumps({
        'status': 'PASS', 'date': '2026-12-02',
        'scope': 'Document integrity, generated specification and preserved research protocol; not submission readiness',
        'testedProductCommit': '5b06fb32988fbd71d775a267f1e06cb251fd9619',
        'gitParentDuringVerification': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'documentManifest': str(manifest.relative_to(ROOT)),
        'documentManifestSha256': hashlib.sha256(manifest.read_bytes()).hexdigest(),
        'runs': runs,
    }, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'status': 'PASS', 'checks': len(runs), 'manifestSha256': hashlib.sha256(manifest.read_bytes()).hexdigest()}))


if __name__ == '__main__':
    main()
