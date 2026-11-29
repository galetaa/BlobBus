// Read back the signed generation from PostgreSQL using the measurement connection.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  bytesToHex, decodeFunctionData, hexToBytes, keccak256, parseTransaction,
  recoverTransactionAddress,
} from 'viem'
import { publicationAbi, verifyElectraBlob } from '@blobbus/chain'
import { unpackBlob } from '@blobbus/protocol'

export async function checkSignedIntent(db, familyId, payer) {
  const { rows: [row] } = await db.query(
    `SELECT b.transport,b.batch_bytes,b.batch_hash,b.message_count,f.blob_versioned_hash,
            t.state,t.tx_hash,t.raw_transaction,t.network_bytes
     FROM publisher.nonce_families f JOIN publisher.batches b ON b.id=f.batch_id
     JOIN publisher.tx_attempts t ON t.family_id=f.id WHERE f.id=$1 AND t.generation=0`,
    [familyId],
  )
  assert.equal(row.state, 'SIGNED')
  const raw = bytesToHex(row.raw_transaction)
  const txHash = keccak256(row.raw_transaction)
  assert.equal(txHash, bytesToHex(row.tx_hash))
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw }), payer)
  const wire = parseTransaction(bytesToHex(row.network_bytes))
  const tx = parseTransaction(raw)
  const { sidecars, ...signedFields } = wire
  assert.deepEqual(signedFields, tx)
  assert.equal(keccak256(row.batch_bytes), bytesToHex(row.batch_hash))
  const call = decodeFunctionData({ abi: publicationAbi, data: tx.data })
  if (row.transport === 'BLOB') {
    assert.equal(tx.type, 'eip4844')
    assert.equal(call.functionName, 'publishBlob')
    assert.equal(call.args[2], row.batch_bytes.length)
    assert.equal(call.args[3], row.message_count)
    const expected = bytesToHex(row.blob_versioned_hash)
    assert.deepEqual(tx.blobVersionedHashes, [expected])
    assert.deepEqual(wire.blobVersionedHashes, [expected])
    assert.equal(sidecars.length, 1)
    const [{ blob, commitment, proof }] = sidecars
    const bytes = hexToBytes(blob)
    verifyElectraBlob(bytes, hexToBytes(commitment), hexToBytes(proof), expected)
    assert.deepEqual(Buffer.from(unpackBlob(bytes)), row.batch_bytes)
  } else {
    assert.equal(tx.type, 'eip1559')
    assert.equal(call.functionName, 'publishCalldata')
    assert.equal(call.args[2], row.message_count)
    assert.equal(call.args[3], bytesToHex(row.batch_bytes))
    assert.deepEqual(row.network_bytes, row.raw_transaction)
  }
  return {
    txHash,
    networkSha256: createHash('sha256').update(row.network_bytes).digest('hex'),
    networkBytes: row.network_bytes.length,
    records: row.message_count,
    batchHash: bytesToHex(row.batch_hash),
    transport: row.transport,
  }
}
