#!/usr/bin/env python3
"""Capture final local browser verification without changing product gates."""
import datetime
import json
import os
import pathlib
import subprocess
import time

audit = pathlib.Path('/workspace/scratch/988189d51dc5/audit')
repo = audit / 'project/BlobBus-unlib'
logs = audit / 'logs'
logs.mkdir(exist_ok=True)
base = dict(os.environ)
base['PATH'] = str(audit / 'tools/bin') + ':' + base['PATH']
base['BB_CHROMIUM_PATH'] = '/tmp/chromium'
base['NODE_OPTIONS'] = '--loader ' + str(audit / 'tools/cloud-ca-loader.mjs')
checks = [
    ('jobs_method_final', 'browser.test.mjs', {
        'BB_UI_EVIDENCE_DIR': str(audit / 'artifacts/method-ui-20261129'),
    }, 'Full production Jobs/benchmark browser suite including method, network configuration states and research catalog'),
    ('policy_ui_subset_final', 'policy-browser.mjs', {
        'BB_POLICY_EVIDENCE': str(audit / 'artifacts/policy-ui-20261129'),
        'NODE_OPTIONS': '--loader ' + str(audit / 'tools/policy-ui-subset-loader.mjs'),
    }, 'POLICY_UI_SUBSET: stops exactly before reader migration; native PostgreSQL recovery drill and all later checks excluded'),
    ('research_ui_final', 'benchmark-research.mjs', {
        'BB_TEST_RESEARCH_BROWSER': '1',
        'BB_RESEARCH_BROWSER_EVIDENCE': str(audit / 'artifacts/research-ui-20261129'),
    }, 'Real PostgreSQL API lifecycle plus Chromium research preflight/run/verification/pinned export/RBAC/corrupt command recovery'),
]
record = {
    'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'gitHead': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip(),
    'nextBuildId': (repo / 'apps/dashboard/web/.next/BUILD_ID').read_text().strip(),
    'environment': 'Disposable real PostgreSQL over loopback TCP; audit-only loader adjusts test file paths for prohibited Unix sockets',
    'checks': [],
}
destination = audit / 'notes/final_ui_evidence_results.json'
for name, filename, extra, scope in checks:
    env = base | extra
    command = ['bash', str(audit / 'tools/postgres-tcp.sh'), '../../apps/dashboard/test/' + filename]
    log = logs / (name + '.log')
    print('START ' + name, flush=True)
    started = time.monotonic()
    with log.open('w') as output:
        result = subprocess.run(command, cwd=repo, env=env, stdout=output, stderr=subprocess.STDOUT, timeout=200, check=False)
    check = {
        'name': name, 'scope': scope, 'command': command,
        'testEnvironment': {'BB_CHROMIUM_PATH': base['BB_CHROMIUM_PATH'], 'NODE_OPTIONS': env['NODE_OPTIONS']} | extra,
        'exitCode': result.returncode, 'durationSeconds': round(time.monotonic() - started, 3),
        'log': str(log),
    }
    record['checks'].append(check)
    destination.write_text(json.dumps(record, indent=2, ensure_ascii=False) + '\n')
    print(('PASS ' if result.returncode == 0 else 'FAIL ') + name + ' ' + str(check['durationSeconds']) + 's', flush=True)
    if result.returncode:
        raise SystemExit(result.returncode)
record['completedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
destination.write_text(json.dumps(record, indent=2, ensure_ascii=False) + '\n')
