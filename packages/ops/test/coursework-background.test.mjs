import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { URL } from 'node:url'
import { launchBackground } from '../src/coursework-demo.mjs'

const exec = promisify(execFile)
const moduleUrl = new URL('../src/coursework-demo.mjs', import.meta.url).href
const ready = (origin) => ({ state: 'READY', operationId: 'dev', profile: 'local-demo', chainMode: 'local-electra', services: ['demo-producer', 'dashboard', 'publisher', 'reader', 'reader-worker', 'publisher-sender', 'demo-consumer', 'event-signer', 'outbox-dispatch', 'publisher-archive', 'reader-archive'], origin })
const failed = (code) => ({ state: 'FAILED', operationId: 'dev', profile: 'local-demo', code })
async function installation(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'bb-background-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const directory = join(base, 'local-demo')
  const runtime = join(directory, 'apps')
  await mkdir(runtime, { recursive: true, mode: 0o700 })
  return { directory, log: join(runtime, 'launcher.log') }
}
function invocation(s, body, options = {}) {
  return [
    '--input-type=module', '-e',
    `import { launchBackground } from ${JSON.stringify(moduleUrl)};
     await launchBackground(${JSON.stringify({ directory: s.directory })}, process.execPath, ['--input-type=module', '-e', ${JSON.stringify(body)}], process.env, ${JSON.stringify({ timeoutMs: 5000, stopTimeoutMs: 3000, ...options })});
     console.log('CALLER_RETURNED');`,
  ]
}

test('caller exits after READY; detached HTTP process and its log remain usable', async (t) => {
  const s = await installation(t)
  const body = `
    import { createServer } from 'node:http';
    const server = createServer((request, response) => {
      if (request.url === '/stop') {
        response.end('stopped'); server.closeAllConnections(); server.close(() => process.exit(0));
      } else {
        process.stderr.write('request-after-caller-exit\\n');
        response.end('still-running');
      }
    });
    // Bound the lifetime of the test fixture even if the assertion fails.
    setTimeout(() => { server.closeAllConnections(); server.close(() => process.exit(0)); }, 15000).unref();
    server.listen(0, '127.0.0.1', () => {
      const report = ${JSON.stringify(ready(''))};
      report.origin = 'http://127.0.0.1:' + server.address().port;
      process.stdout.write(JSON.stringify(report) + '\\n');
    });`
  let origin
  try {
    // execFile waits for the caller's actual exit AND EOF on its output pipes.
    // It would time out if the daemon inherited any of those pipes or if the
    // parent continued awaiting the long-lived service's exit.
    const { stdout } = await exec(process.execPath, invocation(s, body), { timeout: 8000 })
    assert.match(stdout, /CALLER_RETURNED/)
    const report = JSON.parse(stdout.split('\n')[0])
    assert.equal(report.state, 'READY')
    origin = report.origin
    const response = await globalThis.fetch(origin, { signal: globalThis.AbortSignal.timeout(2000) })
    assert.equal(await response.text(), 'still-running')
    assert.match(await readFile(s.log, 'utf8'), /request-after-caller-exit/)
    assert.equal((await lstat(s.log)).mode & 0o777, 0o600)
  } finally {
    if (!origin) {
      const log = await readFile(s.log, 'utf8').catch(() => '')
      try { origin = JSON.parse(log.split('\n')[0]).origin } catch { /* the fixture did not start */ }
    }
    if (origin) await globalThis.fetch(origin + '/stop', { signal: globalThis.AbortSignal.timeout(2000) }).catch(() => {})
  }
})

test('failure before READY returns nonzero and preserves the actual diagnostic, not stale READY', async (t) => {
  const s = await installation(t)
  await writeFile(s.log, JSON.stringify(ready('http://127.0.0.1:3000')) + '\n', { mode: 0o600 })
  const body = `console.log(${JSON.stringify(JSON.stringify(failed('DASHBOARD_START_FAILED_LISTEN_EADDRINUSE')))}); process.exitCode = 4;`
  await assert.rejects(exec(process.execPath, invocation(s, body), { timeout: 8000 }), /DASHBOARD_START_FAILED_LISTEN_EADDRINUSE/)
  const log = await readFile(s.log, 'utf8')
  assert.match(log, /DASHBOARD_START_FAILED_LISTEN_EADDRINUSE/)
  assert.doesNotMatch(log, /"state":"READY"/)
})

test('missing or unfinished READY times out and terminates the owned child gracefully', async (t) => {
  const s = await installation(t)
  const full = ready('http://127.0.0.1:3000')
  const fixture = { ...full, chainMode: 'fixture', services: ['dashboard', 'demo-producer'] }
  const partial = { ...full, services: full.services.filter(name => name !== 'reader-worker') }
  const body = `process.on('SIGTERM', () => { process.stderr.write('\\nTERMINATED\\n'); process.exit(0); });
    console.log(${JSON.stringify(JSON.stringify(fixture))});
    console.log(${JSON.stringify(JSON.stringify(partial))});
    process.stdout.write(${JSON.stringify(JSON.stringify(full))});
    setInterval(() => {}, 1000);`
  await assert.rejects(launchBackground(s, process.execPath, ['-e', body], process.env, { timeoutMs: 800, stopTimeoutMs: 3000 }), /BACKGROUND_START_TIMEOUT/)
  assert.match(await readFile(s.log, 'utf8'), /TERMINATED/)
})

test('interrupt during startup stops the detached child before returning', async (t) => {
  const s = await installation(t)
  const body = `process.on('SIGTERM', () => { process.stderr.write('TERMINATED\\n'); process.exit(0); });
    console.log('WAITING'); setInterval(() => {}, 1000);`
  const caller = spawn(process.execPath, invocation(s, body, { timeoutMs: 5000 }), { stdio: ['ignore', 'ignore', 'pipe'] })
  let diagnostics = ''
  caller.stderr.setEncoding('utf8').on('data', (data) => { diagnostics += data })
  const finished = new Promise((accept, reject) => {
    caller.once('error', reject)
    caller.once('close', (code) => accept(code))
  })
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await readFile(s.log, 'utf8').catch(() => '')).includes('WAITING')) break
      await pause(50)
    }
    assert.match(await readFile(s.log, 'utf8'), /WAITING/)
    caller.kill('SIGINT')
    assert.notEqual(await finished, 0)
    assert.match(diagnostics, /COURSEWORK_INTERRUPTED/)
    assert.match(await readFile(s.log, 'utf8'), /TERMINATED/)
  } finally {
    if (caller.exitCode === null && caller.signalCode === null) caller.kill('SIGTERM')
    await finished
  }
})
