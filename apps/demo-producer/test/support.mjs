import { readFileSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import { privateKeyToAccount } from 'viem/accounts'
import { openProducer, ProducerStore, readApplication } from '../dist/index.js'

const root = new URL('../../../fixtures/gpu-v1/', import.meta.url)
export const command = JSON.parse(
  readFileSync(new URL('create.json', root), 'utf8'),
)
export const envelope = JSON.parse(
  readFileSync(new URL('event.json', root), 'utf8'),
)
export const manifest = readApplication(
  fileURLToPath(new URL('application.json', root)),
  readFileSync(new URL('application.sha256', root), 'utf8').trim(),
  fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)),
)
// Public scalar 1 for the offline Appendix C test identity.
export const signer = privateKeyToAccount('0x' + '1'.padStart(64, '0'))
export function openStore(path, pendingSignatureLimit = 64) {
  return new ProducerStore(openProducer(path), manifest, {
    pendingSignatureLimit,
    requestedUnitsLimit: 1000000000n,
  })
}
