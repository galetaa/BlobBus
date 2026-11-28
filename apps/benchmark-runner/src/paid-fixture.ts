import { readFileSync } from 'node:fs'
import { bytes32 } from '@blobbus/protocol'
import { sha256Hex } from '@blobbus/config'
import { paidLedger, type PaidReceipt } from './accounting.js'

import { directFixturePayloadLengths } from './calibration.js'
export async function paidFixture() {
  const path = new URL(
    '../../../infra/evidence/direct-fallback-electra.json',
    import.meta.url,
  )
  const file = readFileSync(path)
  if (
    sha256Hex(file) !==
    '13601f4b6dffa1b5e6a3ad579df3b29b68d8ca9bfac466f4d867f9c816b2c2b7'
  )
    throw Error('PAID_FIXTURE_CHANGED')
  const source = JSON.parse(file.toString('utf8'))
  const occurrences: {
    tx_hash: string
    event_id: string
    record_index: number
  }[] = [...source.consumer.events, ...source.consumer.directOccurrences]
  const receipts: PaidReceipt[] = source.receipts.map(
    (r: {
      txHash: string
      blockNumber: string
      status: string
      blobGasUsed: string
      blobGasPrice: string
      gasUsed: string
      gasPrice: string
      finalizedAnchor: { number: string }
    }) => {
      if (
        BigInt(r.blockNumber) > BigInt(r.finalizedAnchor.number) ||
        r.status !== '0x1'
      )
        throw Error('RECEIPT_FINALITY_MISMATCH')
      return {
        txHash: bytes32(r.txHash),
        blockNumber: BigInt(r.blockNumber),
        familyId:
          r.txHash === source.fallback.txHash
            ? source.fallback.operationId
            : r.txHash,
        purpose: 'DATA',
        transport: BigInt(r.blobGasUsed) > 0n ? 'BLOB' : 'CALLDATA',
        state: 'FINAL_SUCCESS',
        gasUsed: BigInt(r.gasUsed),
        effectiveGasPrice: BigInt(r.gasPrice),
        blobGasUsed: BigInt(r.blobGasUsed),
        blobGasPrice: BigInt(r.blobGasPrice),
        verifiedEventIds: occurrences
          .filter((o) => '0x' + o.tx_hash === r.txHash)
          .sort((a, b) => a.record_index - b.record_index)
          .map((o) => bytes32('0x' + o.event_id)),
      }
    },
  )
  const report = paidLedger(receipts, await directFixturePayloadLengths())
  if (
    report.finalizedWei !==
      String(
        BigInt(source.fallback.finalized_wei) +
          BigInt(source.publisher.finalizedWei),
      ) ||
    report.uniqueFinalized !== source.consumer.applied
  )
    throw Error('PAID_LEDGER_MISMATCH')
  return {
    source: 'LOCAL_EL_CL',
    genesis: source.consumer.genesis,
    registry: source.consumer.registry,
    ...report,
  }
}
