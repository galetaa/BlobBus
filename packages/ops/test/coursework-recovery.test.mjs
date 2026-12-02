import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { selectRecoveryPython } from '../src/coursework-demo.mjs'

const exec = promisify(execFile)
const helper = fileURLToPath(new URL('../src/coursework-recover.py', import.meta.url))
const supported = process.platform === 'linux'
const interpreter = supported ? await selectRecoveryPython() : undefined
const python = `import runpy,sys; from pathlib import Path
m=runpy.run_path(sys.argv[1]); print(m['recover'](Path(sys.argv[2]), Path(sys.argv[3]), grace=0.25))`
async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'bb-recover-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const repo = join(base, 'repo'), directory = join(base, 'state/local-demo'), file = join(directory, 'apps/launcher.json')
  await mkdir(join(directory, 'apps'), { recursive: true, mode: 0o700 })
  const save = async (pid) => {
    const record = JSON.stringify({ version: 1, instance: randomUUID(), pid, port: 39001, token: 'ab'.repeat(32) })
    await writeFile(file, record, { mode: 0o600 })
    return record
  }
  const recover = () => exec(interpreter, ['-I', '-B', '-c', python, helper, repo, directory], { timeout: 12000 })
  const child = async (script, args, env = {}, hung = false) => {
    const absolute = join(repo, script)
    await mkdir(dirname(absolute), { recursive: true, mode: 0o700 })
    await writeFile(absolute, `process.on('SIGTERM', () => { ${hung ? '' : 'process.exit(0)'} });\nconsole.log('started'); setInterval(() => {}, 1000);`)
    const p = spawn(process.execPath, [absolute, ...args], { cwd: repo, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const ended = new Promise((accept, reject) => { p.once('error', reject); p.once('close', (code, signal) => accept({ code, signal })) })
    t.after(async () => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); await ended })
    await new Promise((accept, reject) => {
      p.stdout.once('data', accept)
      p.once('error', reject)
      p.once('close', () => reject(Error('test process exited before startup')))
    })
    return { p, ended }
  }
  const launcher = (hung = false, extra = {}) => child('packages/ops/src/dev.ts', ['serve', '--profile', 'local-demo', '--json'], { BB_INFRA_STATE_DIR: dirname(directory), BB_ENV: 'local-demo', BB_CONFIG_FILE: '', ...extra }, hung)
  const dashboard = () => child('apps/dashboard/dist/cli.js', ['serve-ui'], { BB_PROFILE: 'local-demo', BB_SUPERVISED: '1', BB_CONTROL_DB_URL_FILE: join(directory, 'credentials/control.url'), BB_SESSION_KEY_FILE: join(directory, 'apps/session.key') })
  return { repo, directory, file, save, recover, child, launcher, dashboard }
}

test('recovery falls back when the first Python lacks pidfd, and refuses if none work', { skip: !supported }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-python-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const missing = join(dir, 'python3')
  await writeFile(missing, '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  assert.equal(await selectRecoveryPython([missing, interpreter]), interpreter)
  await assert.rejects(selectRecoveryPython([missing]), /COURSEWORK_RECOVERY_REQUIRES_LINUX_PIDFD/)
})

test('a zombie PID is stale although kill(pid,0) succeeds', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const code = `import json,os,runpy,sys,uuid; from pathlib import Path
m=runpy.run_path(sys.argv[1]); repo=Path(sys.argv[2]); directory=Path(sys.argv[3]); p=os.fork()
if p==0: os._exit(0)
try:
    os.waitid(os.P_PID,p,os.WEXITED|os.WNOWAIT)
    os.kill(p,0)
    path=directory/'apps/launcher.json'; path.touch(mode=0o600); path.write_text(json.dumps(dict(version=1,instance=str(uuid.uuid4()),pid=p,port=39001,token='ab'*32)))
    assert m['recover'](repo,directory,grace=0.25)=='RECOVERED'
    assert not path.exists()
finally: os.waitpid(p,0)`
  await exec(interpreter, ['-I', '-B', '-c', code, helper, s.repo, s.directory], { timeout: 12000 })
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
})

test('a stale record pointing to an unrelated live PID is removed without signalling it', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const foreign = await s.child('foreign.js', [])
  await s.save(foreign.p.pid)
  await s.recover()
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
  assert.equal(foreign.p.exitCode, null)
  assert.equal(foreign.p.signalCode, null)
  process.kill(foreign.p.pid, 0)
})

test('a dead launcher leaves no orphan dashboard or stale record', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher()
  const dashboard = await s.dashboard()
  await s.save(launcher.p.pid)
  launcher.p.kill('SIGKILL')
  await launcher.ended
  const control = new URL('../src/local-launcher-control.ts', import.meta.url)
  const script = `import { controlLocalLauncher } from ${JSON.stringify(control.href)};
    await controlLocalLauncher(process.argv[1], 'stop')`
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', script, dirname(s.file)], {
    env: { ...process.env, BB_MAIN_DEMO_RECOVER_STALE: '1' },
  }), /LOCAL_LAUNCHER_UNREACHABLE/)
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).pid, launcher.p.pid)
  await s.recover()
  assert.deepEqual(await dashboard.ended, { code: 0, signal: null })
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
})

test('a verified unresponsive launcher stops gracefully and orphan dashboard is also stopped', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher()
  const dashboard = await s.dashboard()
  await s.save(launcher.p.pid)
  await s.recover()
  assert.deepEqual(await launcher.ended, { code: 0, signal: null })
  assert.deepEqual(await dashboard.ended, { code: 0, signal: null })
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
})

test('only a positively identified hung demo launcher is escalated to SIGKILL', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher(true)
  await s.save(launcher.p.pid)
  const { stdout } = await s.recover()
  assert.match(stdout, /SIGKILL/)
  assert.equal((await launcher.ended).signal, 'SIGKILL')
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
})

test('a stopped launcher with an existing PID can be recovered', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher()
  await s.save(launcher.p.pid)
  launcher.p.kill('SIGSTOP')
  const { stdout } = await s.recover()
  assert.match(stdout, /RECOVERED/)
  assert.equal((await launcher.ended).signal, 'SIGKILL')
  await assert.rejects(readFile(s.file), { code: 'ENOENT' })
})

test('a separate live launcher for the same installation prevents stale-record cleanup', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher()
  const unrelated = await s.child('other.js', [])
  const original = await s.save(unrelated.p.pid)
  await assert.rejects(s.recover(), /COURSEWORK_CONCURRENT_LAUNCHER/)
  assert.equal(await readFile(s.file, 'utf8'), original)
  process.kill(launcher.p.pid, 0)
  process.kill(unrelated.p.pid, 0)
})

test('a launcher with a custom profile configuration is never terminated by fallback', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  const launcher = await s.launcher(false, { BB_CONFIG_FILE: '/tmp/explicit-profile.json' })
  const original = await s.save(launcher.p.pid)
  await assert.rejects(s.recover(), /UNVERIFIED_COURSEWORK_LAUNCHER/)
  assert.equal(await readFile(s.file, 'utf8'), original)
  process.kill(launcher.p.pid, 0)
})

test('malformed or symlinked launcher records are not removed', { skip: !supported }, async (t) => {
  const s = await fixture(t)
  await writeFile(s.file, '{}', { mode: 0o600 })
  await assert.rejects(s.recover(), /INVALID_COURSEWORK_LAUNCHER_RECORD/)
  assert.equal(await readFile(s.file, 'utf8'), '{}')
  const other = join(s.directory, 'apps/other')
  await writeFile(other, 'untouched', { mode: 0o600 })
  await rm(s.file)
  await symlink(other, s.file)
  await assert.rejects(s.recover())
  assert.equal(await readFile(other, 'utf8'), 'untouched')
  assert.equal(await readFile(s.file, 'utf8'), 'untouched')
})
