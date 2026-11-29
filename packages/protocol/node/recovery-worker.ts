import { parentPort } from 'node:worker_threads'
import { recover } from 'tiny-secp256k1'
import { hexToBytes, keccak256 } from 'viem'
import type { matchesProducer } from '@blobbus/protocol'
import { canonicalRecoveryBit } from '#signature'

function matches([
  digest,
  signature,
  producer,
]: Parameters<typeof matchesProducer>) {
  const parity = canonicalRecoveryBit(signature)
  if (parity === undefined) return false
  const compact = hexToBytes(signature).subarray(0, 64)
  let publicKey
  try {
    publicKey = recover(hexToBytes(digest), compact, parity, false)
  } catch (error) {
    // An in-range r can still fail the library's x-coordinate check.
    if (error instanceof TypeError && error.message === 'Expected Signature')
      return false
    throw error
  }
  return (
    publicKey !== null &&
    '0x' + keccak256(publicKey.subarray(1)).slice(-40) === producer
  )
}

const port = parentPort
if (!port) throw new Error('RECOVERY_WORKER_REQUIRED')
port.on('message', (tuples: Parameters<typeof matchesProducer>[]) => {
  port.postMessage(tuples.map(matches))
})
