import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

ROOT = Path('/workspace/scratch/988189d51dc5/work/BlobBus-unlib')
BASE = Path('/workspace/scratch/988189d51dc5/work/release-qualification-c0f64e49fe51')
CANDIDATE = Path('/workspace/scratch/988189d51dc5/work/releases/r1-c0f64e49fe51')
RUNTIME = Path('/workspace/scratch/988189d51dc5/work/installed-r1-c0f64e49fe51')
PIN = '221d753bb5f97ba7268ec3bb954da3c14330433ef9fe5ca09ceb456a3cd24ba7'
os.umask(0o077)
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / 'scripts/release'))
from installed_electra import verify_install

def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def save(result):
    (BASE / 'installed-result.json').write_text(json.dumps(result, indent=2) + '\n')

result = {
    'format': 'blobbus-installed-candidate-observation-v1',
    'scope': 'same-host automated offline installation, native PostgreSQL recovery, installed browser exercise',
    'independentHumanAcceptance': False,
    'liveElectraQualification': False,
    'pinnedPlaywrightBrowser': False,
    'candidate': str(CANDIDATE),
    'runtime': str(RUNTIME),
    'sourceManifestSha256': PIN,
    'startedAt': now(),
    'commands': [],
    'state': 'RUNNING',
}
save(result)
try:
    assert hashlib.sha256((CANDIDATE / 'release.json').read_bytes()).hexdigest() == PIN
    manifest = json.loads((CANDIDATE / 'release.json').read_text())
    integrity = json.loads((BASE / 'integrity.json').read_text())
    assert integrity['state'] == 'INTEGRITY_VERIFIED'
    assert integrity['sha256'] == PIN
    result['commit'] = manifest['commit']
    result['buildSha256'] = manifest['buildSha256']
    assert not RUNTIME.exists() and not RUNTIME.is_symlink()
    RUNTIME.mkdir(mode=0o700)
    shutil.copytree(CANDIDATE / 'source', RUNTIME, dirs_exist_ok=True)
    shutil.copytree(CANDIDATE / 'build', RUNTIME, dirs_exist_ok=True)
    RUNTIME.chmod(0o700)
    assert not (RUNTIME / '.git').exists()
    result['hasGitHistory'] = False
    result['checkedInstalledFilesBeforeInstall'] = verify_install(RUNTIME, manifest['files'])
    env = {k: os.environ[k] for k in ['HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'PNPM_HOME'] if k in os.environ}
    env.update(PATH='/workspace/scratch/988189d51dc5/work/tools/bin:' + os.environ['PATH'],
               TMPDIR='/workspace/scratch/988189d51dc5/work/release-tmp',
               CI='true', NEXT_TELEMETRY_DISABLED='1', TZ='UTC')
    def run(name, args, extra=None, timeout=240):
        entry = {'name': name, 'argv': args, 'cwd': str(RUNTIME), 'startedAt': now(), 'log': name + '.log'}
        result['commands'].append(entry)
        save(result)
        started = time.monotonic()
        with (BASE / entry['log']).open('w') as log:
            try:
                process = subprocess.run(args, cwd=RUNTIME, env={**env, **(extra or {})}, stdout=log, stderr=subprocess.STDOUT, timeout=timeout)
                entry['exitCode'] = process.returncode
            except subprocess.TimeoutExpired:
                entry['exitCode'] = None
                entry['error'] = 'COMMAND_TIMEOUT'
        entry['finishedAt'] = now()
        entry['durationMs'] = round((time.monotonic() - started) * 1000)
        entry['state'] = 'PASSED' if entry['exitCode'] == 0 else 'FAILED'
        entry['logSha256'] = hashlib.sha256((BASE / entry['log']).read_bytes()).hexdigest()
        save(result)
        print(json.dumps(entry), flush=True)
        return entry['exitCode'] == 0
    assert run('installed-offline-install', ['pnpm', 'install', '--frozen-lockfile', '--offline', '--store-dir', '/workspace/.pnpm-store'])
    result['checkedInstalledFilesAfterInstall'] = verify_install(RUNTIME, manifest['files'])
    result['runtimeMode'] = oct(RUNTIME.stat().st_mode & 0o777)
    save(result)
    browser = run('installed-browser', ['bash', 'packages/db/test/postgres.sh', '../../apps/dashboard/test/browser.test.mjs'], {
        'BB_TEST_PG_TRANSPORT': 'tcp',
        'BB_CHROMIUM_PATH': '/tmp/chromium',
        'BB_UI_EVIDENCE_DIR': str(BASE / 'installed-ui'),
    }, timeout=210)
    recovery = run('installed-full-backup', ['bash', 'packages/db/test/postgres.sh', '../ops/test/full-backup.integration.mjs'], {
        'BB_TEST_PG_TRANSPORT': 'tcp',
    }, timeout=180)
    result['checkedInstalledFilesAfterExercises'] = verify_install(RUNTIME, manifest['files'])
    assert result['checkedInstalledFilesBeforeInstall'] == result['checkedInstalledFilesAfterInstall'] == result['checkedInstalledFilesAfterExercises']
    assert hashlib.sha256((CANDIDATE / 'release.json').read_bytes()).hexdigest() == PIN
    result['candidateManifestUnchanged'] = True
    result['installedManifestFilesUnchanged'] = True
    result['state'] = 'PASSED' if browser and recovery else 'FAILED'
except Exception as error:
    result['state'] = 'FAILED'
    result['error'] = type(error).__name__ + ': ' + str(error)
    raise
finally:
    result['finishedAt'] = now()
    save(result)
    print(json.dumps(result), flush=True)
