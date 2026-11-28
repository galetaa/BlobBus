import assert from 'node:assert/strict'
import test from 'node:test'
import kzg from 'c-kzg'
import { bytesToHex, commitmentToVersionedHash } from 'viem'
import { initializeKzg, sampleBlob, verifySidecar } from './probe.mts'

test('verifies retrieved bytes against the transaction hash and rejects changed bytes', () => {
  initializeKzg()
  const blob = sampleBlob()
  const commitment = kzg.blobToKzgCommitment(blob)
  const hash = commitmentToVersionedHash({ commitment: bytesToHex(commitment) })
  const sidecar = {
    blob: bytesToHex(blob),
    kzg_commitment: bytesToHex(commitment),
    kzg_proof: bytesToHex(kzg.computeBlobKzgProof(blob, commitment)),
  }
  assert.equal(verifySidecar(sidecar, hash).bytes, 131072)
  blob[1] = 1
  assert.throws(() =>
    verifySidecar({ ...sidecar, blob: bytesToHex(blob) }, hash),
  )
  assert.throws(() => verifySidecar(sidecar, '0x01'))
})
