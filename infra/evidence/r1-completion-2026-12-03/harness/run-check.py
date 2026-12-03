#!/usr/bin/env python3
"""Record a real command and its result without inheriting secrets into evidence."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[4]
OUT = Path(__file__).resolve().parents[1]


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def main():
    name, *command = sys.argv[1:]
    if not name or not all(c.isalnum() or c in '-_' for c in name) or not command:
        raise SystemExit('usage: run-check.py CHECK-NAME PROGRAM [ARG ...]')
    records = OUT / 'checks'
    records.mkdir(parents=True, exist_ok=True)
    record = records / f'{name}.json'
    log = records / f'{name}.log'
    if record.exists() or log.exists():
        raise SystemExit(f'refusing to overwrite an existing check: {name}')
    source = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    diff = subprocess.check_output(['git', 'diff', '--binary', 'HEAD'], cwd=ROOT)
    entry = {
        'name': name,
        'sourceCommit': source,
        'trackedDiffSha256': hashlib.sha256(diff).hexdigest(),
        'trackedChangedFiles': subprocess.check_output(
            ['git', 'diff', '--name-only', 'HEAD'], cwd=ROOT, text=True
        ).splitlines(),
        'branch': subprocess.check_output(['git', 'branch', '--show-current'], cwd=ROOT, text=True).strip(),
        'origin': 'OBSERVED_IN_CURRENT_WORKSPACE',
        'command': command,
        'startedAt': now(),
        'environment': {k: os.environ[k] for k in (
            'BB_TEST_PG_TRANSPORT', 'BB_TEST_CLOUD_TLS', 'BB_TEST_CLOUD_BROWSER',
            'BB_TEST_PG_PROFILE', 'BB_CHROMIUM_PATH', 'FOUNDRY_SOLC',
            'BB_TEST_SETUP_LOST_RESPONSE', 'BB_TEST_RESEARCH_BROWSER',
            'BB_TEST_CLOUD_RESTORE',
            'NODE_NO_WARNINGS', 'NEXT_TELEMETRY_DISABLED',
        ) if k in os.environ},
        'status': 'RUNNING',
    }
    record.write_text(json.dumps(entry, ensure_ascii=False, indent=2) + '\n')
    started = time.monotonic()
    with log.open('wb') as output:
        result = subprocess.run(command, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT, check=False)
    entry.update({
        'finishedAt': now(),
        'elapsedSeconds': round(time.monotonic() - started, 3),
        'exitCode': result.returncode,
        'status': 'PASS' if result.returncode == 0 else 'FAIL',
        'sourceCommitAfter': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'trackedDiffSha256After': hashlib.sha256(subprocess.check_output(
            ['git', 'diff', '--binary', 'HEAD'], cwd=ROOT
        )).hexdigest(),
        'log': str(log.relative_to(OUT)),
    })
    record.write_text(json.dumps(entry, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(entry, ensure_ascii=False))
    raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
