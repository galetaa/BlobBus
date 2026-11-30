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
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { Buffer } from 'node:buffer'
import {
  observeBeforeFinality,
  provisionConsumer,
  verifyConsumer,
  verifyPaidSettlement,
} from './consumer-qualification.mjs'
import {
  withholdSidecars,
  recoverPrivateBlob,
} from './retrieval-qualification.mjs'
import { promisify } from 'node:util'
import { root as checkout } from '../src/profile.ts'
import { storage, storageComposeFile } from '../src/storage.ts'

const exec = promisify(execFile)
test(
  'local launcher boots the owner and preserves an authenticated SQLite draft across child restarts',
  { timeout: process.env.BB_TEST_LOCAL_CONSUMER === '1' ? 1500000 : 300000 },
  async (t) => {
    const installed = process.env.BB_TEST_INSTALLED_ROOT
    const root = installed || checkout
    const base = await mkdtemp(join(tmpdir(), 'bb-ui-'))
    process.env.BB_INFRA_STATE_DIR = base
    const state = storage('local-demo')
    const liveProfile = process.env.BB_TEST_LOCAL_ELECTRA_PROFILE
    const profileFile =
      liveProfile || resolve(root, 'infra/profiles/local-demo.json')
    const profile = JSON.parse(await readFile(profileFile))
    // Qualification only uses credentials created for this disposable installation.
    delete profile.consumer
    delete profile.publisherSender
    delete profile.producerDelivery
    const pipeline = process.env.BB_TEST_LOCAL_PIPELINE === '1'
    const ui = process.env.BB_TEST_LOCAL_UI === '1'
    if (ui) assert.ok(pipeline)
    const broadcast = process.env.BB_TEST_LOCAL_BROADCAST === '1'
    const consume = process.env.BB_TEST_LOCAL_CONSUMER === '1'
    if (consume) assert.ok(broadcast)
    if (broadcast) assert.ok(pipeline)
    if (pipeline) assert.ok(liveProfile)
    const directory = dirname(resolve(profileFile))
    if (liveProfile) {
      assert.equal(profile.chain.mode, 'local-electra')
      profile.profile = 'local-demo'
      for (const key of ['deployment', 'executionUrlFile', 'beaconUrlFile'])
        profile.chain[key] = resolve(directory, profile.chain[key])
    }
    let readerDb, sidecarGate
    if (process.env.BB_TEST_LOCAL_RETRIEVAL_RETRY === '1') {
      assert.ok(broadcast && consume && liveProfile)
      sidecarGate = await withholdSidecars(profile.chain, base, async () => {
        if (!readerDb) return false
        const claim = await readerDb.query(
          'SELECT 1 FROM reader.retrieval_retries WHERE started_at IS NOT NULL AND finished_at IS NULL LIMIT 1',
        )
        return claim.rowCount === 1
      })
      t.after(() => sidecarGate.close())
    }
    const reserve = createServer()
    reserve.listen(0, '127.0.0.1')
    await once(reserve, 'listening')
    profile.gatewayPort = reserve.address().port
    await new Promise((accept) => reserve.close(accept))
    for (const key of ['manifest', 'schemas'])
      profile.application[key] = resolve(directory, profile.application[key])
    profile.admissionPolicy = resolve(directory, profile.admissionPolicy)
    const application = JSON.parse(await readFile(profile.application.manifest))
    const lane = application.allowedProducerEpochs[0]
    let producerDelivery
    if (pipeline) {
      assert.equal(application.chainId, '4311928')
      assert.equal(lane.producer, '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf')
      producerDelivery = {
        producer: lane.producer,
        signerKeyFile: join(base, 'fixture-signer.key'),
        intakeCredentialFile: join(base, 'intake.key'),
      }
      // Public BB-1 test fixture key, usable only on this private test network.
      await writeFile(
        producerDelivery.signerKeyFile,
        '0x' + '1'.padStart(64, '0'),
        { mode: 0o600 },
      )
    }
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
      await readerDb?.end()
      await exec(
        'docker',
        [
          'compose',
          '-f',
          storageComposeFile(state),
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
      const entry = {
        'infra:up': ['packages/ops/src/compose.ts', 'up'],
        'db:migrate': ['packages/ops/src/migrate.ts'],
        'owner:bootstrap': ['packages/ops/src/dev.ts', 'bootstrap-owner'],
      }
      const command = installed ? process.execPath : 'pnpm'
      const prefix = installed ? entry[action] : ['--silent', action]
      const { stdout } = await exec(command, [...prefix, ...args], {
        ...options, env: { ...env, ...extra },
      })
      return JSON.parse(stdout)
    }
    assert.equal((await cli('infra:up')).state, 'PASSED')
    assert.equal((await cli('db:migrate')).state, 'PASSED')
    const owner = {
      login: 'local.owner',
      displayName: 'Владелец',
      appIds: [application.appId],
      scopes: ['jobs:read', 'jobs:write', 'events:read'],
      jobGrants: [],
    }
    if (broadcast)
      owner.scopes.push('scheduler:operate', 'config:read', 'operations:read')
    if (pipeline) {
      owner.scopes.push('jobs:publish', 'events:publish')
      owner.jobGrants.push({
        appId: application.appId,
        producer: lane.producer,
        producerEpoch: lane.producerEpoch,
        streamIds: [lane.streamId],
        serviceClasses: [2],
      })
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
                  ...(profile.publisherSender ? ['publisher-sender'] : []),
                  'demo-producer',
                  ...(profile.producerDelivery
                    ? ['outbox-dispatch', 'event-signer']
                    : []),
                  ...(profile.consumer ? ['demo-consumer'] : []),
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
    let before = await start(Boolean(installed))
    const page = await globalThis.fetch(origin + '/jobs')
    assert.equal(page.status, 200)
    const initialHtml = await page.text()
    assert.match(initialHtml, /BlobBus/)
    assert.equal((await (await globalThis.fetch(origin + '/bff/v1/auth/setup')).json()).state, 'COMPLETE')
    const initialAssets = [...new Set(
      [...initialHtml.matchAll(/\b(?:src|href)="(\/_next\/static\/[^"<>]+)"/g)]
        .map((match) => match[1])
        .filter((path) => /\.(js|css)$/.test(path)),
    )]
    assert.ok(initialAssets.some((path) => path.endsWith('.js')))
    assert.ok(initialAssets.some((path) => path.endsWith('.css')))
    for (const path of initialAssets) {
      const asset = await globalThis.fetch(origin + path)
      assert.equal(asset.status, 200, path)
      assert.match(
        asset.headers.get('content-type') ?? '',
        path.endsWith('.css') ? /^text\/css/ : /^(application|text)\/javascript/,
        path,
      )
      assert.ok((await asset.arrayBuffer()).byteLength > 0, path)
    }
    const missingAsset = await globalThis.fetch(
      origin + '/_next/static/chunks/missing-blobbus-test.js',
    )
    assert.equal(missingAsset.status, 404)
    assert.doesNotMatch(missingAsset.headers.get('content-type') ?? '', /text\/html/)
    await missingAsset.text()
    const login = await globalThis.fetch(origin + '/bff/v1/auth/login', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ login: owner.login, password }),
    })
    assert.equal(login.status, 200)
    const session = await login.json()
    const cookie = login.headers.get('set-cookie').split(';')[0]
    if (liveProfile) {
      env.BB_READER_API_KEY_FILE = join(base, 'read.key')
      const keys = [
        [
          'events:read',
          pipeline ? 2 : lane.serviceClasses[0],
          env.BB_READER_API_KEY_FILE,
        ],
      ]
      if (producerDelivery)
        keys.push(['events:publish', 2, producerDelivery.intakeCredentialFile])
      for (const [scope, serviceClass, file] of keys) {
        const issued = await globalThis.fetch(
          origin + '/bff/v1/control/api-keys',
          {
            method: 'POST',
            headers: {
              origin,
              cookie,
              'content-type': 'application/json',
              'x-csrf-token': session.csrfToken,
              'idempotency-key': randomUUID(),
            },
            body: JSON.stringify({
              label: 'Local ' + scope,
              ownerId: bootstrap.ownerId,
              scopes: [scope],
              appIds: [application.appId],
              producerEpochs: [
                { producer: lane.producer, producerEpoch: lane.producerEpoch },
              ],
              serviceClasses: [serviceClass],
              reason: 'Настройка отдельной тестовой установки',
            }),
          },
        )
        assert.equal(issued.status, 201)
        const credential = await issued.json()
        await writeFile(file, credential.apiKey, { mode: 0o600, flag: 'wx' })
      }
      await stop()
      profile.producerDelivery = producerDelivery
      await writeFile(config, JSON.stringify(profile))
      before = await start(true)
    }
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
    const draftUrl = origin + '/bff/v1/jobs/drafts/' + receipt.draftId
    let earlyBackup
    let publication, browserEvidence
    async function admission(contextId, eventId, sending = false) {
      const db = new pg.Client({
        connectionString: await readFile(
          join(state.credentials, 'publisher.url'),
          'utf8',
        ),
      })
      await db.connect()
      try {
        const result = await db.query(
          `SELECT q.state, q.accepted_at, q.deadline_at, q.policy_version, octet_length(s.signature) AS signature_bytes, s.crypto_result
           FROM publisher.queue_items q JOIN publisher.event_signatures s USING (context_id,event_id)
           WHERE q.context_id=$1 AND q.event_id=$2`,
          [contextId, Buffer.from(eventId.slice(2), 'hex')],
        )
        assert.equal(result.rowCount, 1)
        const [row] = result.rows
        assert.ok(
          (sending
            ? ['QUEUED', 'RESERVED', 'DISPATCHED', 'SETTLED']
            : ['QUEUED']
          ).includes(row.state),
        )
        assert.equal(row.signature_bytes, 65)
        assert.equal(row.crypto_result, 'VALID')
        assert.ok(row.policy_version > 0 && row.deadline_at >= row.accepted_at)
        return row
      } finally {
        await db.end()
      }
    }
    if (pipeline) {
      let eventId
      if (ui) {
        const { publishLiveDraft } = await import(
          '../../../apps/dashboard/test/publish-live-draft.mjs'
        )
        browserEvidence = await publishLiveDraft(
          origin,
          receipt.draftId,
          owner.login,
          password,
        )
        eventId = browserEvidence.eventId
      } else {
        const published = await globalThis.fetch(draftUrl + '/publish', {
          method: 'POST',
          headers: {
            origin,
            cookie,
            'content-type': 'application/json',
            'x-csrf-token': session.csrfToken,
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            expectedRevision: receipt.revision,
            reason: 'Проверка публикации',
          }),
        })
        assert.equal(published.status, 202)
        eventId = (await published.json()).eventId
      }
      assert.match(eventId, /^0x[0-9a-f]{64}$/)
      let outboxState
      const until = Date.now() + 20000
      while (Date.now() < until) {
        const read = await globalThis.fetch(draftUrl, { headers: { cookie } })
        assert.equal(read.status, 200)
        outboxState = (await read.json()).publicationStatus.outboxState
        if (outboxState === 'ADMITTED') break
        await delay(150)
      }
      assert.equal(outboxState, 'ADMITTED')
      publication = {
        eventId,
        outboxState,
        admission: await admission(before.publisherContextId, eventId),
      }
    }
    let flushId
    if (broadcast) {
      const runtime = await globalThis.fetch(
        origin + '/bff/v1/scheduler/runtime',
        {
          headers: { cookie },
        },
      )
      assert.equal(runtime.status, 200)
      const { revision } = await runtime.json()
      const accepted = await globalThis.fetch(
        origin + '/bff/v1/scheduler/flush',
        {
          method: 'POST',
          headers: {
            origin,
            cookie,
            'content-type': 'application/json',
            'x-csrf-token': session.csrfToken,
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            appId: application.appId,
            expectedRevision: revision,
            reason: 'Проверка отправки принятого события после перезапуска',
          }),
        },
      )
      assert.equal(accepted.status, 202)
      const op = await accepted.json()
      assert.equal(op.status, 'PENDING')
      flushId = op.operationId
    }
    let moneyCheck, startObserved
    if (broadcast) {
      const fees = {
        maxFeePerGas: '5000000000',
        maxPriorityFeePerGas: '1000000000',
        maxFeePerBlobGas: '1000000000',
        maxGasLimit: '1000000',
        gasMarginBps: '12000',
      }
      const raw = JSON.stringify(fees)
      profile.publisherSender = {
        payer: process.env.BB_TEST_LOCAL_PAYER_ADDRESS,
        payerKeyFile: resolve(process.env.BB_TEST_LOCAL_PAYER_KEY_FILE),
        initialNonce: '0',
        totalBudgetWei: '10000000000000000',
        feesFile: join(base, 'fees.json'),
        feesSha256: createHash('sha256').update(raw).digest('hex'),
      }
      await writeFile(profile.publisherSender.feesFile, raw)
      if (consume && process.env.BB_TEST_LOCAL_STALE_BACKUP !== '1') {
        const { bindTestSender, policyQualification, startWithObserver } =
          await import('./policy-qualification.mjs')
        await bindTestSender(
          state,
          before.publisherContextId,
          profile.publisherSender,
        )
        startObserved = () =>
          startWithObserver(
            state,
            before.publisherContextId,
            publication.eventId,
            () => start(true),
          )
        moneyCheck = policyQualification(
          origin,
          cookie,
          session.csrfToken,
          application.appId,
        )
        publication.money = {
          activated: await moneyCheck.activate({
            totalBudgetWei: '9007199254740993',
            maxFeePerGas: '4000000000',
            maxPriorityFeePerGas: '600000000',
            maxFeePerBlobGas: '700000000',
          }),
        }
      }
    }
    await stop()
    if (broadcast) {
      if (consume)
        profile.consumer = await provisionConsumer({
          state,
          base,
          profile,
          appId: application.appId,
          context: before.readerContextId,
          ownerId: bootstrap.ownerId,
        })
      await writeFile(config, JSON.stringify(profile))
      if (process.env.BB_TEST_LOCAL_STALE_BACKUP === '1') {
        const { backupBeforeDispatch } = await import(
          './stale-sender-drill.mjs'
        )
        earlyBackup = await backupBeforeDispatch(
          state,
          base,
          profile,
          before.publisherContextId,
        )
      }
    }
    let after = await (startObserved ? startObserved() : start(true))
    if (moneyCheck)
      publication.attemptReconciliation =
        await moneyCheck.observeSubmission(flushId)
    const restored = await globalThis.fetch(
      origin + '/bff/v1/jobs/drafts/' + receipt.draftId,
      { headers: { cookie } },
    )
    assert.equal(restored.status, 200)
    const restoredBody = await restored.json()
    assert.equal(restoredBody.draft.title, draft.title)
    if (publication) {
      assert.equal(restoredBody.draft.state, 'PUBLISHED')
      assert.equal(restoredBody.draft.publishedEventId, publication.eventId)
      assert.equal(
        restoredBody.publicationStatus.outboxState,
        publication.outboxState,
      )
      const view = restoredBody.publicationStatus.admission
      assert.equal(
        view.acceptedAt,
        publication.admission.accepted_at.toISOString(),
      )
      assert.equal(
        view.deadlineAt,
        publication.admission.deadline_at.toISOString(),
      )
      assert.equal(view.admissionState, publication.admission.state)
      assert.equal(view.policyVersion, publication.admission.policy_version)
      assert.equal(view.result, 'ACCEPTED')
      if (ui)
        publication.browser = {
          receiptObserved: true,
          screenshot: browserEvidence.screenshot,
        }
      const current = await admission(
        after.publisherContextId,
        publication.eventId,
        broadcast,
      )
      if (flushId) {
        let op
        for (let i = 0; i < 240; i++) {
          const response = await globalThis.fetch(
            origin + '/bff/v1/scheduler/operations/' + flushId,
            { headers: { cookie } },
          )
          assert.equal(response.status, 200)
          op = await response.json()
          if (op.status !== 'PENDING') break
          await delay(250)
        }
        assert.equal(op.status, 'SUCCEEDED')
        assert.deepEqual(op.result, { state: 'PREPARED', familyId: flushId })
        publication.schedulerFlush = {
          operationId: flushId,
          result: op.result,
          recoveredAfterPublisherRestart: true,
        }
      }
      for (const field of [
        'accepted_at',
        'deadline_at',
        'policy_version',
        'signature_bytes',
        'crypto_result',
      ])
        assert.deepEqual(current[field], publication.admission[field])
      if (broadcast) {
        if (sidecarGate)
          publication.retrievalRetry = await recoverPrivateBlob(
            origin,
            cookie,
            session.csrfToken,
            sidecarGate,
          )
        async function observePublication(occurrence) {
          const checked = await globalThis.fetch(
            origin + '/bff/v1/publications/' + occurrence.publicationId,
            { headers: { cookie } },
          )
          assert.equal(checked.status, 200)
          const evidence = await checked.json()
          assert.equal(evidence.transactionHash, occurrence.transactionHash)
          assert.equal(evidence.blockHash, occurrence.blockHash)
          assert.equal(evidence.availability, 'AVAILABLE')
          assert.equal(evidence.batchStatus, 'VALID')
          assert.equal(evidence.verificationPending, false)
          assert.ok(
            evidence.records.some(
              (record) =>
                record.eventId === publication.eventId &&
                record.result === 'VALID',
            ),
          )
          assert.ok(
            evidence.observations.some((row) => row.outcome === 'AVAILABLE'),
          )
          if (occurrence.transport === 'BLOB') {
            const commitment = Buffer.from(
              evidence.verifiedKzg.commitment.slice(2),
              'hex',
            )
            const versioned = createHash('sha256').update(commitment).digest()
            versioned[0] = 1
            assert.equal(
              '0x' + versioned.toString('hex'),
              evidence.announcedVersionedHash,
            )
            assert.equal(
              evidence.verifiedKzg.versionedHash,
              evidence.announcedVersionedHash,
            )
            assert.ok(evidence.verifiedKzg.blockBlobIndex !== undefined)
            assert.ok(evidence.archiveCopy)
          }
          return evidence
        }
        const deadline = Date.now() + (consume ? 1200000 : 120000)
        while (Date.now() < deadline) {
          const event = await globalThis.fetch(
            origin + '/bff/v1/events/' + publication.eventId,
            { headers: { cookie } },
          )
          if (event.status === 200) {
            const detail = await event.json()
            const occurrence = detail.occurrences.find((o) =>
              ['FINALIZED', 'INCLUDED'].includes(o.chainState),
            )
            if (
              moneyCheck &&
              occurrence?.chainState === 'INCLUDED' &&
              !publication.runtime
            ) {
              const observed = await observePublication(occurrence)
              if (observed.chainState === 'INCLUDED')
                publication.includedReaderEvidence = observed
              if (installed && consume)
                publication.beforeFinality = await observeBeforeFinality(
                  state, readerDb, publication.eventId, occurrence.transactionHash,
                )
              const paused = await moneyCheck.runtime('pause', 'both')
              assert.equal(paused.result.dispatchPaused, true)
              assert.equal(paused.result.intakePaused, true)
              publication.runtime = {
                includedBlock: occurrence.blockNumber,
                paused,
              }
            }
            if (
              detail.verification === 'VALID' &&
              occurrence?.availability === 'AVAILABLE' &&
              (!consume ||
                (occurrence.chainState === 'FINALIZED' &&
                  detail.readyForDelivery))
            ) {
              assert.equal(detail.eventId, publication.eventId)
              assert.equal(occurrence.publisher, profile.publisherSender.payer)
              publication.readerEvidence = await observePublication(occurrence)
              publication.occurrence = occurrence
              break
            }
          } else assert.equal(event.status, 404)
          await delay(consume ? 2500 : 400)
        }
        assert.ok(
          publication.occurrence,
          'Reader did not report an available canonical occurrence',
        )
      }
    }
    if (consume) {
      publication.settlement = await verifyPaidSettlement(
        state,
        publication.eventId,
        publication.occurrence.transactionHash,
        flushId,
      )
      if (moneyCheck) {
        const { limits } = publication.money.activated
        const paid = publication.settlement
        assert.equal(paid.budgetWei, limits.totalBudgetWei)
        assert.equal(paid.signedFeeCap, limits.maxFeePerGas)
        assert.equal(paid.signedTip, limits.maxPriorityFeePerGas)
        if (publication.occurrence.transport === 'BLOB')
          assert.equal(paid.signedBlobFeeCap, limits.maxFeePerBlobGas)
        publication.money.afterSettlement = await moneyCheck.activate({
          totalBudgetWei: '0',
        })
        assert.equal(
          publication.money.afterSettlement.finalizedWei,
          paid.finalizedWei,
        )
        assert.equal(publication.money.afterSettlement.overcommitted, true)
      }
      publication.consumer = await verifyConsumer(
        state,
        readerDb,
        profile.consumer.subscriptionId,
        publication.eventId,
        draft.jobId,
      )
      if (process.env.BB_TEST_LOCAL_DLQ_REPLAY === '1') {
        const { verifyPrivateDeliveryReplay } = await import(
          './dlq-qualification.mjs'
        )
        publication.deliveryReplay = await verifyPrivateDeliveryReplay({
          state,
          base,
          profile,
          appId: application.appId,
          context: after.readerContextId,
          ownerId: bootstrap.ownerId,
          readerOrigin: after.readerOrigin,
          origin,
          cookie,
          csrf: session.csrfToken,
          eventId: publication.eventId,
          readerDb,
        })
      }
      if (moneyCheck) {
        assert.ok(
          publication.runtime,
          'Observed live inclusion before paused reconciliation',
        )
        const resumed = await moneyCheck.runtime('resume', 'both')
        assert.equal(resumed.result.dispatchPaused, false)
        assert.equal(resumed.result.intakePaused, false)
        publication.runtime.resumed = resumed
      }
      await stop()
      after = await start(true)
      if (moneyCheck) {
        const recorded = publication.attemptReconciliation
        assert.deepEqual(
          await moneyCheck.reconciliation(recorded.operation.operationId),
          recorded.operation,
        )
        recorded.afterRestart = await moneyCheck.attempt(
          recorded.selected.attemptId,
        )
        assert.equal(
          recorded.afterRestart.txHash,
          publication.occurrence.transactionHash,
        )
        assert.equal(recorded.afterRestart.receipt.finalized, true)
        assert.equal(recorded.afterRestart.reservedWei, '0')
        assert.equal(
          recorded.afterRestart.finalizedWei,
          publication.settlement.finalizedWei,
        )
      }
      if (moneyCheck)
        assert.deepEqual(
          await moneyCheck.budget(),
          publication.money.afterSettlement,
        )
      assert.deepEqual(
        await verifyConsumer(
          state,
          readerDb,
          profile.consumer.subscriptionId,
          publication.eventId,
          draft.jobId,
        ),
        publication.consumer,
      )
    }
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
      if (earlyBackup) {
        await stop()
        const { inspectAfterInclusion } = await import(
          './stale-sender-drill.mjs'
        )
        publication.staleBackup = await inspectAfterInclusion(
          earlyBackup,
          base,
          profile,
          before.publisherContextId,
          publication,
        )
      }
      if (consume && process.env.BB_TEST_LOCAL_DRILL === '1') {
        await stop()
        const { drillAfterStop } = await import('./drill-qualification.mjs')
        publication.recovery = await drillAfterStop(state, base, publication)
      }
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
              ...(publication && { publication }),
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
