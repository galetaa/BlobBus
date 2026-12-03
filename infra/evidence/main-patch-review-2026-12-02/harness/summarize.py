#!/usr/bin/env python3
"""Summarize preserved execution records; never turn a blocked attempt into PASS."""
import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[4]
OUT = Path(__file__).resolve().parents[1]
SOURCE = '5b06fb32988fbd71d775a267f1e06cb251fd9619'
TEST_COMMIT = '9876ce84375af2b8395cf9133e2bdffa6cfe8072'
BROWSERS = ['jobs-headless', 'setup-browser', 'cloud-browser', 'policy-browser',
            'reader-browser', 'research-browser', 'setup-lost-response', 'jobs-finality-guards']
CORE = ['build', 'lint', 'typecheck', 'docs', 'unit', 'integration', 'contracts', 'protocol-vectors']


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    checks = {}
    for path in sorted((OUT / 'checks').glob('*.json')):
        entry = json.loads(path.read_text())
        if entry['status'] == 'RUNNING':
            raise SystemExit(f'check still running: {path.name}')
        checks[entry['name']] = {
            'status': entry['status'], 'exitCode': entry['exitCode'],
            'record': str(path.relative_to(OUT)), 'recordSha256': sha(path),
            'log': entry['log'], 'logSha256': sha(OUT / entry['log']),
            'sourceCommit': entry['sourceCommit'],
        }
    for name in CORE + BROWSERS + ['cloud-rls', 'guards-lint']:
        assert checks[name]['status'] == 'PASS', name
    unit = (OUT / 'checks/unit.log').read_text()
    integration = (OUT / 'checks/integration.log').read_text()
    contracts = (OUT / 'checks/contracts.log').read_text()
    counts = {
        'nodeUnitPassed': sum(map(int, re.findall(r'# pass (\d+)', unit))),
        'pythonUnitPassed': sum(map(int, re.findall(r'Ran (\d+) tests? in ', unit))),
        'nodeIntegrationPassed': sum(map(int, re.findall(r'# pass (\d+)', integration))),
        'foundryPassed': int(re.search(r': (\d+) tests passed, 0 failed', contracts)[1]),
        'successfulBrowserInvocations': len(BROWSERS),
        'distinctBrowserScenarios': 7,
    }
    assert counts['nodeUnitPassed'] == 232 and counts['pythonUnitPassed'] == 30
    assert counts['nodeIntegrationPassed'] == 50 and counts['foundryPassed'] == 6
    app_delta = subprocess.check_output(
        ['git', 'diff', '--name-only', SOURCE, TEST_COMMIT, '--', 'apps', 'packages', 'contracts'],
        cwd=ROOT, text=True,
    ).splitlines()
    assert app_delta == ['apps/dashboard/test/browser.test.mjs'], app_delta
    tested_guard = json.loads((OUT / 'checks/jobs-finality-guards.json').read_text())
    assert tested_guard['trackedDiffSha256'] == sha(OUT / 'harness/finality-regression.patch')
    assert tested_guard['trackedDiffSha256After'] == tested_guard['trackedDiffSha256']
    checks['jobs-browser']['classification'] = 'ENVIRONMENT_BLOCKED_BEFORE_PAGE_LOAD'
    checks['jobs-browser']['resolvedBy'] = 'jobs-headless'
    source = {
        'archive': json.loads((OUT / 'targeted/input-static-audit.json').read_text()),
        'adoptedBranch': 'main', 'adoptedProductCommit': SOURCE,
        'previousMain': '39392076b818590ad9e8554717a4b2dabbdaffc3',
        'integrationMethod': 'verified Git bundle; fast-forward of main',
        'courseworkHeadPreserved': 'a6581b67eb6f1d705b5776887f38e6674a893b09',
        'courseworkWorkingTreeOverlayAppliedToMain': False,
        'regressionTestCommit': TEST_COMMIT,
        'productCodeModifiedAfterUserPatch': False,
        'applicationTreeDelta': app_delta,
        'regressionDiffSha256': sha(OUT / 'harness/finality-regression.patch'),
    }
    (OUT / 'source-provenance.json').write_text(json.dumps(source, ensure_ascii=False, indent=2) + '\n')
    summary = {
        'format': 'blobbus-main-patch-review-v1',
        'date': '2026-12-02', 'status': 'PASS',
        'scope': 'Review and repeat local verification of the supplied main patch; not full R1 acceptance',
        'generatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'source': 'source-provenance.json', 'environment': 'environment.json',
        'productCommit': SOURCE, 'regressionTestCommit': TEST_COMMIT,
        'counts': counts, 'checks': checks,
        'browserScenarioNames': [
            'Jobs CRUD, accounts, publishing and responsive UI',
            'First administrator and stale setup form',
            'Lost setup response recovered by ordinary login',
            'Cloud profile, shared data, conflicts, session and membership isolation',
            'Publisher policy, budgets and operation controls',
            'Reader evidence, content access, recovery and delivery replay',
            'Research jobs, stop/restart and verified exports',
        ],
        'extraFinalityGuard': {
            'status': 'PASS', 'sourceFile': 'apps/dashboard/test/browser.test.mjs',
            'checks': [
                'positive valid authorized included available observation',
                'unverified/invalid/conflicting signature state',
                'unauthorized or unchecked producer authorization',
                'halted reader and conflict blocking reasons',
                'missing/orphaned/corrupt/unavailable/unknown observation',
                'HTTP503 while a prior VALID observation remains cached',
                'consumer APPLIED before and after acknowledgment',
                'transition to finalized occurrence',
            ],
            'imageProvenance': 'screenshots/jobs-guards/job-waiting-for-finality-provenance.json',
            'newLiveChainObservation': False,
        },
        'targetedEvidence': 'targeted/',
        'discoveryRegression': {
            'status': 'PASS', 'observedRows': 376, 'genericPreparedPlanRows': 376,
            'limit': 4096, 'log': 'targeted/discovery-regression.log',
            'beforeValue4652Origin': 'supplied main-integration-2026-12-02/checks.json; not re-measured here',
        },
        'suppliedEvidence': {
            'directory': '../main-integration-2026-12-02',
            'classification': 'USER_SUPPLIED_RECORDS_REVIEWED_NOT_REEXECUTED_HERE',
            'items': ['checks.json', 'launcher.json', 'transport.json', 'live-publication.json', 'recovery.json'],
        },
        'limits': [
            'Full desktop Chrome could not create its AF_UNIX singleton socket; same-version official headless shell passed the real browser scenarios.',
            'PostgreSQL used the built-in loopback TCP/SCRAM runner; native Unix socket branch was not exercised in this restricted environment.',
            'One execution host and independent browser sessions; the owner-confirmed physical A/B topology remains separate user evidence.',
            'Docker, Tailscale, native MinIO and private Electra were not rerun here; their supplied records retain their original scope.',
            'No new normative G6 performance campaign, full G7 matrix, security image qualification or financial-savings claim.',
        ],
        'formalR1Qualification': 'OPEN',
        'studentMetadataAndDefense': 'Unknown metadata is left explicit; no submission or defense is claimed.',
    }
    (OUT / 'verification.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'status': summary['status'], 'counts': counts, 'checks': len(checks)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
