import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import {
  initializeKzg,
  sample,
  sampleBlob,
  verifySidecar,
} from '../../infra/m0/probe.mts'

// Recreate the fixed M0 probe payload and validate the recorded CL proof offline.
const matrix = JSON.parse(readFileSync(process.argv[2]))
assert.equal(initializeKzg(matrix.setupSha256), matrix.setupSha256)
const blob = '0x' + sampleBlob().toString('hex')
const data = '0x' + sample.toString('hex')
const successful = matrix.transactions.filter(
  (tx) => tx.receiptStatus === 'success',
)
assert(successful.some((tx) => tx.type === 'eip1559' && tx.input === data))
const tx = successful.findLast((item) => item.type === 'eip4844')
assert.equal(BigInt(tx.blobGasUsed), 131072n)
const { retrieval } = tx
const verified = verifySidecar(
  {
    blob,
    kzg_commitment: retrieval.commitment,
    kzg_proof: retrieval.proof,
  },
  retrieval.versionedHash,
)
for (const [name, value] of Object.entries(verified))
  assert.equal(retrieval[name], value)
