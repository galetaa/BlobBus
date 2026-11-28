import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { root } from '../src/profile.ts'
import { storage } from '../src/storage.ts'

const exec = promisify(execFile)
test(
  'local launcher boots the owner and preserves an authenticated SQLite draft across child restarts',
  { timeout: 300000 },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), 'bb-ui-'))
    process.env.BB_INFRA_STATE_DIR = base
    const state = storage('local-demo')
    const profile = JSON.parse(
      await readFile(resolve(root, 'infra/profiles/local-demo.json')),
    )
    const reserve = createServer()
    reserve.listen(0, '127.0.0.1')
    await once(reserve, 'listening')
    profile.gatewayPort = reserve.address().port
    await new Promise((accept) => reserve.close(accept))
    for (const key of ['manifest', 'schemas'])
      profile.application[key] = resolve(
        root,
        'infra/profiles',
        profile.application[key],
      )
    profile.admissionPolicy = resolve(
      root,
      'infra/profiles',
      profile.admissionPolicy,
    )
    const config = join(base, 'config.json')
    await writeFile(config, JSON.stringify(profile))
    const args = ['--', '--profile', 'local-demo', '--config', config, '--json']
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      BB_INFRA_STATE_DIR: base,
      BB_ALLOW_LOCAL_HTTP: 'true',
      NEXT_TELEMETRY_DISABLED: '1',
      BB_STORAGE_STATE: state.directory,
      BB_HOST_GID: String(process.getgid()),
    }
    const origin = 'http://127.0.0.1:' + profile.gatewayPort
    const options = { env, cwd: root, timeout: 160000 }
    let live
    async function stop() {
      if (!live) return
      // pnpm and the service supervisor run in a disposable process group.
      const { child, done } = live
      if (child.exitCode === null && child.signalCode === null)
        process.kill(-child.pid, 'SIGTERM')
      await done
      live = undefined
    }
    t.after(async () => {
      await stop()
      await exec(
        'docker',
        [
          'compose',
          '-f',
          'infra/compose/compose.yaml',
          '--project-name',
          state.project,
          '--profile',
          'local-demo',
          'down',
          '--volumes',
        ],
        options,
      )
      await rm(base, { recursive: true, force: true })
    })
    async function cli(action, extra = {}) {
      return JSON.parse(
        (
          await exec('pnpm', ['--silent', action, ...args], {
            ...options,
            env: { ...env, ...extra },
          })
        ).stdout,
      )
    }
    assert.equal((await cli('infra:up')).state, 'PASSED')
    assert.equal((await cli('db:migrate')).state, 'PASSED')
    const application = JSON.parse(await readFile(profile.application.manifest))
    const owner = {
      login: 'local.owner',
      displayName: 'Владелец',
      appIds: [application.appId],
      scopes: ['jobs:read', 'jobs:write'],
      jobGrants: [],
    }
    const password = randomBytes(24).toString('hex')
    const account = join(base, 'owner.json'),
      secret = join(base, 'owner.secret')
    await writeFile(account, JSON.stringify(owner), { mode: 0o600 })
    await writeFile(secret, password, { mode: 0o600 })
    assert.equal(
      (
        await cli('owner:bootstrap', {
          BB_OWNER_PROFILE_FILE: account,
          BB_OWNER_PASSWORD_FILE: secret,
        })
      ).state,
      'PASSED',
    )
    async function start(built) {
      const child = spawn(
        built ? process.execPath : 'pnpm',
        built
          ? [resolve(root, 'packages/ops/src/dev.ts'), 'serve', ...args]
          : ['--silent', 'dev', ...args],
        {
          cwd: root,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      )
      const done = once(child, 'exit')
      live = { child, done }
      const lines = createInterface({ input: child.stdout })
      try {
        for await (const line of lines) {
          if (!line.startsWith('{')) continue
          const report = JSON.parse(line)
          assert.equal(report.state, 'READY', report.code)
          assert.equal(report.origin, origin)
          assert.deepEqual(report.services, ['demo-producer', 'dashboard'])
          return
        }
        assert.fail('Launcher exited before READY')
      } finally {
        lines.close()
      }
    }
    await start(false)
    const page = await globalThis.fetch(origin)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /fixture/)
    const login = await globalThis.fetch(origin + '/bff/v1/auth/login', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: owner.login, password }),
    })
    assert.equal(login.status, 200)
    const session = await login.json()
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const fixture = JSON.parse(
      await readFile(resolve(root, 'fixtures/gpu-v1/create.json')),
    )
    const draft = {
      appId: application.appId,
      producer: fixture.producer,
      producerEpoch: '0',
      streamId: fixture.streamId,
      serviceClass: 2,
      ...fixture.payload,
      jobId: randomUUID(),
      title: 'Сохранённый черновик',
    }
    const response = await globalThis.fetch(origin + '/bff/v1/jobs/drafts', {
      method: 'POST',
      headers: {
        origin,
        cookie,
        'content-type': 'application/json',
        'x-csrf-token': session.csrfToken,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(draft),
    })
    assert.equal(response.status, 201)
    const receipt = await response.json()
    await stop()
    await start(true)
    const restored = await globalThis.fetch(
      origin + '/bff/v1/jobs/drafts/' + receipt.draftId,
      { headers: { cookie } },
    )
    assert.equal(restored.status, 200)
    assert.equal((await restored.json()).draft.title, draft.title)
  },
)
