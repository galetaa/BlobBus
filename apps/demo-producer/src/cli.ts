import { telemetryFromEnvironment, workerMetrics } from '@blobbus/observability/telemetry'
import { workerLifecycle } from '@blobbus/config/worker-lifecycle'
import { ProducerCheckpoints } from './checkpoints.js'
import { serveDrafts } from './draft-service.js'
import { PublisherClient } from '@blobbus/sdk'
import { dispatchNext } from './dispatch.js'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { privateKeyToAccount } from 'viem/accounts'
import { address, bytes32, signature65, uint64 } from '@blobbus/protocol'
import { parseExactJson } from '@blobbus/config'
import { migrateProducer, openProducer } from './database.js'
import { ProducerStore } from './store.js'
import { seedCoursework } from './coursework-seed.js'
import { readApplication, readBounded } from '@blobbus/config/files'

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      manifest: { type: 'string' },
      sha256: { type: 'string' },
      schemas: { type: 'string' },
      command: { type: 'string' },
      publisher: { type: 'string' },
      'event-id': { type: 'string' },
      'command-key': { type: 'string' },
      'credential-file': { type: 'string' },
      'key-file': { type: 'string' },
      'pending-limit': { type: 'string' },
      'units-limit': { type: 'string' },
    },
  })
  const [action, ...rest] = positionals
  if (!values.db || rest.length) throw new Error('INVALID_ARGUMENTS')
  if (action === 'migrate') {
    migrateProducer(values.db)
    return
  }
  if (
    !values.manifest ||
    !values.sha256 ||
    !values.schemas ||
    !values['pending-limit']
  )
    throw new Error('MISSING_CONFIGURATION')
  const manifest = readApplication(
    values.manifest,
    values.sha256,
    values.schemas,
  )
  const db = openProducer(values.db)
  try {
    const store = new ProducerStore(db, manifest, {
      pendingSignatureLimit: Number(uint64(values['pending-limit'])),
      requestedUnitsLimit: BigInt(
        uint64(values['units-limit'] ?? '1000000000'),
      ),
    })
    const checkpoints = new ProducerCheckpoints(store)
    if (action === 'seed-coursework') {
      if (process.env.BB_COURSEWORK_SEED !== '1') throw new Error('COURSEWORK_SEED_DISABLED')
      console.log(JSON.stringify(seedCoursework(store)))
    } else if (action === 'prepare-checkpoint' && values.command) {
      console.log(
        JSON.stringify({
          checkpointId: checkpoints.prepare(
            parseExactJson(readBounded(values.command, 8192), 8192),
          ),
        }),
      )
    } else if (
      action === 'sign-checkpoint' &&
      values['command-key'] &&
      values['key-file']
    ) {
      const account = privateKeyToAccount(
        bytes32(readBounded(values['key-file'], 128).toString('ascii').trim()),
      )
      const envelope = await checkpoints.sign(
        values['command-key'],
        account.address.toLowerCase(),
        async (hash) => signature65(await account.sign({ hash })),
      )
      console.log(
        JSON.stringify({
          checkpointId: envelope.expectedCheckpointId,
          state: 'READY_TO_SEND',
        }),
      )
    } else if (
      action === 'submit-checkpoint' &&
      values['command-key'] &&
      values.publisher &&
      values['credential-file']
    ) {
      const client = new PublisherClient(
        values.publisher,
        readBounded(values['credential-file'], 1024).toString('ascii').trim(),
        manifest,
      )
      console.log(
        JSON.stringify(await checkpoints.submit(values['command-key'], client)),
      )
    } else if (action === 'serve') await serveDrafts(store)
    else if (action === 'append' && values.command) {
      console.log(
        JSON.stringify({
          eventId: store.append(
            parseExactJson(readBounded(values.command, 32768), 32768),
          ),
        }),
      )
    } else if (
      (action === 'sign-pending' || action === 'sign-worker') &&
      values['key-file']
    ) {
      const key = bytes32(
        readBounded(values['key-file'], 128).toString('ascii').trim(),
      )
      const account = privateKeyToAccount(key)
      const producer = address(account.address.toLowerCase())
      if (
        process.env.BB_EXPECTED_PRODUCER &&
        address(process.env.BB_EXPECTED_PRODUCER) !== producer
      )
        throw new Error('PRODUCER_KEY_MISMATCH')
      const lifecycle = workerLifecycle()
      try {
        lifecycle.ready()
        while (!lifecycle.stopping) {
          const id = await store.signPending(producer, (hash) =>
            account.sign({ hash }),
          )
          if (id)
            console.log(JSON.stringify({ eventId: id, state: 'READY_TO_SEND' }))
          else if (action === 'sign-worker') await delay(1000)
          else break
        }
      } finally {
        lifecycle.close()
      }
    } else if (
      (action === 'dispatch-pending' ||
        action === 'dispatch-worker' ||
        action === 'status') &&
      values.publisher &&
      values['credential-file']
    ) {
      const client = new PublisherClient(
        values.publisher,
        readBounded(values['credential-file'], 1024).toString('ascii').trim(),
        manifest,
      )
      if (action === 'status') {
        const id = bytes32(values['event-id'])
        store.signedEnvelope(id)
        console.log(JSON.stringify(await client.getStatus(id)))
        return
      }
      const lifecycle = workerLifecycle()
      const telemetry = telemetryFromEnvironment('demo-producer')
      let closeMetrics: (() => Promise<void>) | undefined
      try {
        closeMetrics = await workerMetrics(telemetry)
        if (process.env.BB_SUPERVISED === '1') await client.preflight()
        lifecycle.ready()
        while (!lifecycle.stopping) {
          const result = await telemetry.span('producer.dispatch', { app_id: manifest.appId }, () => dispatchNext(store, client))
          if (result) console.log(JSON.stringify(result))
          else if (action === 'dispatch-worker') await delay(1000)
          else break
        }
      } finally {
        await closeMetrics?.()
        lifecycle.close()
      }
    } else throw new Error('INVALID_ARGUMENTS')
  } finally {
    db.close()
  }
}
main().catch((err: unknown) => {
  // Native binding/validation exceptions may carry SQL or caller-supplied text.
  const message =
    err instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.message)
      ? err.message
      : 'PRODUCER_COMMAND_FAILED'
  console.error(message)
  process.exitCode = 1
})
