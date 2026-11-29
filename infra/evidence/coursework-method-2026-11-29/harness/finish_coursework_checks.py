"""Run final source checks with explicit per-command results; no product edits."""
from pathlib import Path
from datetime import datetime, timezone
import json
import os
import subprocess
import sys
import time

base = Path('/workspace/scratch/988189d51dc5/audit')
repo = base / 'project/BlobBus-unlib'
environment = os.environ.copy()
environment['PATH'] = str(base / 'tools/bin') + ':' + environment['PATH']
environment['NEXT_TELEMETRY_DISABLED'] = '1'
environment['NODE_NO_WARNINGS'] = '1'
commands = [
    ('lint', ['pnpm', 'lint']),
    ('typecheck', ['pnpm', 'typecheck']),
    ('build', ['pnpm', 'build']),
    ('unit', ['pnpm', 'test:unit']),
    ('contracts', ['pnpm', 'test:contracts']),
    ('analysis', ['python3', '-B', '-m', 'unittest', 'discover', '-s', 'apps/benchmark-runner/analysis']),
    ('dev', ['pnpm', 'test:dev']),
    ('docs', ['pnpm', 'docs:check']),
    ('course_integrity', ['pnpm', 'course:check', '--integrity-only']),
    ('frozen_inputs', ['sha256sum', '-c', 'apps/benchmark-runner/protocol/SHA256SUMS']),
]
result_file = base / 'notes/final_coursework_checks.json'
results = json.loads(result_file.read_text()) if sys.argv[1:] and result_file.exists() else []
if sys.argv[1:]:
    requested = set(sys.argv[1:])
    commands = [(name, command) for name, command in commands if name in requested]
    if len(commands) != len(requested):
        raise SystemExit('Unknown check name')
for name, command in commands:
    start = time.monotonic()
    record = {
        'name': name, 'command': command,
        'startedAt': datetime.now(timezone.utc).isoformat(),
        'gitCommitAtStart': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip(),
    }
    print(json.dumps({'started': name}), flush=True)
    log = base / 'logs' / ('final_' + name + '.log')
    with log.open('w') as output:
        try:
            finished = subprocess.run(command, cwd=repo, env=environment, stdout=output, stderr=subprocess.STDOUT, timeout=600)
            record['exitCode'] = finished.returncode
            record['status'] = 'PASS' if finished.returncode == 0 else 'FAIL'
        except subprocess.TimeoutExpired:
            record['status'] = 'TIMEOUT'
    record['durationSeconds'] = round(time.monotonic() - start, 3)
    record['log'] = str(log)
    results.append(record)
    result_file.write_text(json.dumps(results, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps(record, ensure_ascii=False), flush=True)
    if record['status'] != 'PASS':
        raise SystemExit(1)

