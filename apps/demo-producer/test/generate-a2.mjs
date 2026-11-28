import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { Buffer } from 'node:buffer'
import { sha256Hex } from '@blobbus/config'
import {
  migrateProducer,
  openProducer,
  ProducerStore,
  readApplication,
} from '../dist/index.js'
import {
  fixtureCommands,
  fixtureManifest,
  signFixture,
  expectedProjection,
  projectionDigest,
} from './a2-fixture.mjs'
const root = fileURLToPath(
    new URL('../../../fixtures/gpu-acceptance/', import.meta.url),
  ),
  tmp = mkdtempSync(join(tmpdir(), 'bb-a2-vectors-'))
const app = Buffer.from(JSON.stringify(fixtureManifest(), null, 2) + '\n')
writeFileSync(join(root, 'application.json'), app)
writeFileSync(join(root, 'application.sha256'), sha256Hex(app) + '\n')
try {
  const manifest = readApplication(
    join(root, 'application.json'),
    sha256Hex(app),
    fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
  )
  const file = join(tmp, 'producer.sqlite')
  migrateProducer(file)
  const store = new ProducerStore(openProducer(file), manifest, {
    pendingSignatureLimit: 128,
    requestedUnitsLimit: 1000n,
  })
  try {
    const events = []
    for (const { cmd, created } of fixtureCommands()) {
      const id = store.append(cmd, () => created)
      await store.signPending(cmd.producer, (hash) =>
        signFixture(cmd.producer, hash),
      )
      events.push(store.signedEnvelope(id))
    }
    writeFileSync(
      join(root, 'events.json'),
      JSON.stringify(events, null, 2) + '\n',
    )
    writeFileSync(
      join(root, 'expected.json'),
      JSON.stringify(
        {
          eventsSha256: sha256Hex(readFileSync(join(root, 'events.json'))),
          uniqueEvents: 60,
          completed: 18,
          created: 6,
          laneCount: 6,
          sequence: '10',
          consumedUnits: '18',
          businessSha256: projectionDigest(expectedProjection()),
        },
        null,
        2,
      ) + '\n',
    )
  } finally {
    store.db.close()
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
