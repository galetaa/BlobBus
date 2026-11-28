// Fault injection exists only in the integration harness.
import process from 'node:process'
import pg from 'pg'
import { readApplication } from '@blobbus/config/files'
import { ApiKeyAuth } from '../dist/auth.js'
import { AdmissionStore } from '../dist/admission.js'
import { admissionPolicy, defaultPolicy } from '../dist/policy.js'
import { publisherServer } from '../dist/server.js'

process.once('message', async ({ phase, path, pin, schemas, contextId }) => {
  const manifest = readApplication(path, pin, schemas)
  const pool = new pg.Pool({ user: 'bb_test_publisher' })
  pool.on('connect', (client) => {
    const query = client.query.bind(client)
    client.query = (sql, ...args) => {
      if (sql !== 'COMMIT') return query(sql, ...args)
      if (phase === 'before') process.kill(process.pid, 'SIGKILL')
      return query(sql, ...args).then(() =>
        process.kill(process.pid, 'SIGKILL'),
      )
    }
  })
  const store = new AdmissionStore(
    pool,
    contextId,
    manifest,
    admissionPolicy(manifest, defaultPolicy),
  )
  const auth = new ApiKeyAuth(new pg.Pool({ user: 'bb_test_intake_auth' }))
  const app = publisherServer(store, auth, 100)
  process.send(await app.listen({ host: '127.0.0.1', port: 0 }))
})
