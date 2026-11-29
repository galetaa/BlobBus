import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import kzg from 'c-kzg'

const setupDigest =
  'd39b9f2d047cc9dca2de58f264b6a09448ccd34db967881a6713eacacf0f26b7'
let initialized = false
export function initializeKzg() {
  if (initialized) return kzg
  const path = createRequire(import.meta.url).resolve(
    'c-kzg/deps/c-kzg/trusted_setup.txt',
  )
  if (
    createHash('sha256').update(readFileSync(path)).digest('hex') !==
    setupDigest
  )
    throw new Error('KZG_SETUP_MISMATCH')
  kzg.loadTrustedSetup(0, path)
  initialized = true
  return kzg
}

// Load and verify the pinned setup before a long-running sender advertises readiness.
export function prepareElectraKzg(): void {
  initializeKzg()
}
