import { readFileSync } from 'node:fs'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { URL } from 'node:url'
import pg from 'pg'
import { loadApplicationManifest, sha256Hex } from '@blobbus/config'
import { admissionPolicy } from '../dist/policy.js'
import { AdmissionStore } from '../dist/admission.js'

// A fresh OS process has neither an admission object nor an in-memory bucket.
// Only the parent's private fixture file and the actual database are reused.
const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const raw = Buffer.from(JSON.stringify(input.manifest))
const schemas = new Map(input.manifest.schemas.map(({ file }) => [file,
  readFileSync(new URL('../../../packages/config/schemas/' + file, import.meta.url))]))
const manifest = loadApplicationManifest(raw, sha256Hex(raw), schemas)
const db = new pg.Pool({ user: 'bb_test_publisher' })
try {
  const store = new AdmissionStore(db, input.contextId, manifest,
    admissionPolicy(manifest, input.policy))
  const results = await Promise.all(input.events.map(async event => {
    try { return { result: (await store.admit(event, event.expectedEventId)).result } }
    catch (error) { return { code: error.code } }
  }))
  process.stdout.write(JSON.stringify(results))
} finally { await db.end() }
