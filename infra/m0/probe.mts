import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import kzg from 'c-kzg'
import { bytesToHex, hexToBytes, type Hex } from 'viem'

const require = createRequire(import.meta.url)
export function initializeKzg(expectedSha256?: string) {
  const setup = require.resolve('c-kzg/deps/c-kzg/trusted_setup.txt')
  const digest = createHash('sha256').update(readFileSync(setup)).digest('hex')
  if (expectedSha256 !== undefined) assert.equal(digest, expectedSha256)
  kzg.loadTrustedSetup(0, setup)
  return digest
}

// Fixed transport-only sample. BB-1 event/ABI validation belongs to M1.
export const sample = Buffer.from('BlobBus BB-001 transport probe v1')
export function sampleBlob() {
  const framed = Buffer.alloc(4 + sample.length)
  framed.writeUInt32BE(sample.length)
  sample.copy(framed, 4)
  const blob = Buffer.alloc(kzg.BYTES_PER_BLOB)
  for (let offset = 0; offset < framed.length; offset += 31) {
    framed.copy(blob, 1 + 32 * (offset / 31), offset, offset + 31)
  }
  return blob
}

export function fixedHex(value: unknown, bytes: number): Hex {
  assert(
    typeof value === 'string' &&
      value.length === bytes * 2 + 2 &&
      /^0x[0-9a-f]+$/i.test(value),
  )
  return value as Hex
}

export function verifySidecar(sidecar: unknown, expectedHash: Hex) {
  assert(
    sidecar &&
      typeof sidecar === 'object' &&
      'blob' in sidecar &&
      'kzg_commitment' in sidecar &&
      'kzg_proof' in sidecar,
  )
  const commitment = hexToBytes(fixedHex(sidecar.kzg_commitment, 48))
  const versionedHash = createHash('sha256').update(commitment).digest()
  versionedHash[0] = 1
  assert.equal(bytesToHex(versionedHash), expectedHash)
  const blob = hexToBytes(fixedHex(sidecar.blob, kzg.BYTES_PER_BLOB))
  const proof = hexToBytes(fixedHex(sidecar.kzg_proof, 48))
  assert(kzg.verifyBlobKzgProof(blob, commitment, proof))
  assert(
    Buffer.from(blob).equals(sampleBlob()),
    'unexpected recovered probe bytes',
  )
  return {
    versionedHash: expectedHash,
    commitment: bytesToHex(commitment),
    proof: bytesToHex(proof),
    blobSha256: createHash('sha256').update(blob).digest('hex'),
    bytes: blob.length,
  }
}
