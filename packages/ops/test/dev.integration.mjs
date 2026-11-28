import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import pg from 'pg'
import { Buffer } from 'node:buffer'
import { formatApiKey } from '../../config/src/api-key.ts'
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
    const liveProfile = process.env.BB_TEST_LOCAL_ELECTRA_PROFILE
    const profileFile =
      liveProfile || resolve(root, 'infra/profiles/local-demo.json')
    const profile = JSON.parse(await readFile(profileFile))
    const directory = dirname(resolve(profileFile))
    if (liveProfile) {
      assert.equal(profile.chain.mode, 'local-electra')
      profile.profile = 'local-demo'
      for (const key of ['deployment', 'executionUrlFile', 'beaconUrlFile'])
        profile.chain[key] = resolve(directory, profile.chain[key])
    }
    const reserve = createServer()
    reserve.listen(0, '127.0.0.1')
    await once(reserve, 'listening')
    profile.gatewayPort = reserve.address().port
    await new Promise((accept) => reserve.close(accept))
    for (const key of ['manifest', 'schemas'])
      profile.application[key] = resolve(directory, profile.application[key])
    profile.admissionPolicy = resolve(directory, profile.admissionPolicy)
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
    let live, readerDb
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
      await readerDb?.end()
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
      scopes: ['jobs:read', 'jobs:write', 'events:read'],
      jobGrants: [],
    }
    const password = randomBytes(24).toString('hex')
    const account = join(base, 'owner.json'),
      secret = join(base, 'owner.secret')
    await writeFile(account, JSON.stringify(owner), { mode: 0o600 })
    await writeFile(secret, password, { mode: 0o600 })
    const bootstrap = await cli('owner:bootstrap', {
      BB_OWNER_PROFILE_FILE: account,
      BB_OWNER_PASSWORD_FILE: secret,
    })
    assert.equal(bootstrap.state, 'PASSED')
    if (liveProfile) {
      const control = new pg.Client({
        connectionString: await readFile(
          join(state.credentials, 'control.url'),
          'utf8',
        ),
      })
      await control.connect()
      try {
        const id = randomUUID(),
          key = randomBytes(32)
        await control.query(
          "INSERT INTO control.api_keys(key_id,secret_digest,owner_id,label,profile) VALUES($1,$2,$3,'dev qualification','local-demo')",
          [id, createHash('sha256').update(key).digest(), bootstrap.ownerId],
        )
        const lane = application.allowedProducerEpochs[0]
        await control.query(
          "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,$5)",
          [
            id,
            Buffer.from(application.appId.slice(2), 'hex'),
            Buffer.from(lane.producer.slice(2), 'hex'),
            lane.producerEpoch,
            lane.serviceClasses[0],
          ],
        )
        env.BB_READER_API_KEY_FILE = join(base, 'read.key')
        await writeFile(env.BB_READER_API_KEY_FILE, formatApiKey(id, key), {
          mode: 0o600,
        })
      } finally {
        await control.end()
      }
      readerDb = new pg.Client({
        connectionString: await readFile(
          join(state.credentials, 'reader.url'),
          'utf8',
        ),
      })
      await readerDb.connect()
    }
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
          assert.deepEqual(
            report.services,
            liveProfile
              ? [
                  'publisher',
                  'reader',
                  'reader-worker',
                  'demo-producer',
                  'dashboard',
                ]
              : ['demo-producer', 'dashboard'],
          )
          return report
        }
        assert.fail('Launcher exited before READY')
      } finally {
        lines.close()
      }
    }
    const before = await start(false)
    const page = await globalThis.fetch(origin)
    assert.equal(page.status, 200)
    assert.match(await page.text(), liveProfile ? /Electra/ : /fixture/)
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
    const after = await start(true)
    const restored = await globalThis.fetch(
      origin + '/bff/v1/jobs/drafts/' + receipt.draftId,
      { headers: { cookie } },
    )
    assert.equal(restored.status, 200)
    assert.equal((await restored.json()).draft.title, draft.title)
    if (liveProfile) {
      assert.equal(before.readerContextId, after.readerContextId)
      assert.equal(before.publisherContextId, after.publisherContextId)
      const health = await globalThis.fetch(
        after.readerOrigin + '/health/ready',
      )
      assert.equal(health.status, 200)
      assert.equal(
        (await globalThis.fetch(after.publisherOrigin + '/health/ready'))
          .status,
        200,
      )
      const unknown = await globalThis.fetch(
        origin + '/bff/v1/events/0x' + 'a'.repeat(64),
        { headers: { cookie } },
      )
      assert.equal(unknown.status, 404)
      const {
        rows: [cursor],
      } = await readerDb.query(
        'SELECT last_number,halted_reason FROM reader.scan_cursors WHERE context_id=$1',
        [after.readerContextId],
      )
      const deployment = JSON.parse(await readFile(profile.chain.deployment))
      assert.equal(cursor.halted_reason, null)
      assert.ok(
        cursor.last_number !== null &&
          BigInt(cursor.last_number) >= BigInt(deployment.firstScanBlock),
      )
      if (process.env.BB_TEST_LOCAL_ELECTRA_RESULT)
        await writeFile(
          process.env.BB_TEST_LOCAL_ELECTRA_RESULT,
          JSON.stringify(
            {
              chainId: application.chainId,
              genesisHash: deployment.genesisHash,
              registry: application.registry,
              deploymentTx: deployment.deploymentTx,
              firstScanBlock: deployment.firstScanBlock,
              scanBlock: cursor.last_number,
              services: after.services,
              contextIdsPreserved: true,
              ownerSessionPreserved: true,
              draftPreserved: true,
              readerReady: health.status,
              missingEventViaBff: unknown.status,
              configSha256: after.configSha256,
            },
            null,
            2,
          ) + '\n',
          { flag: 'wx' },
        )
    }
  },
)
