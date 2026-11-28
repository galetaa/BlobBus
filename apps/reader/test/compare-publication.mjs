// Validate the saved cross-service receipt, including the commitment-to-hash binding.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { URL } from 'node:url'
import { join } from 'node:path'
import process from 'node:process'
import {
  occurrence,
  readerPublication,
  retrievalRetryOperation,
} from '@blobbus/config/reader-view'

function readReport(directory) {
  if (!directory)
    return JSON.parse(
      readFileSync(
        new URL(
          '../../../infra/evidence/event-content/publication-electra.json',
          import.meta.url,
        ),
      ),
    )
  if (statSync(directory).isFile())
    return JSON.parse(readFileSync(directory, 'utf8'))
  const bytes = readFileSync(join(directory, 'application.json'))
  const { publication } = JSON.parse(bytes)
  const deploymentQualification = JSON.parse(
    readFileSync(join(directory, 'result.json')),
  )
  return {
    source: 'PRIVATE_ELECTRA_GETH_LIGHTHOUSE',
    applicationRunSha256: createHash('sha256').update(bytes).digest('hex'),
    deploymentQualification,
    includedReaderDetail: publication.includedReaderEvidence,
    finalizedBffDetail: publication.readerEvidence,
    readerOccurrence: publication.occurrence,
    consumer: publication.consumer,
    ...(publication.retrievalRetry && {
      retrievalRetry: publication.retrievalRetry,
    }),
  }
}
const report = readReport(process.argv[2])
assert.equal(report.source, 'PRIVATE_ELECTRA_GETH_LIGHTHOUSE')
assert.match(report.applicationRunSha256, /^[a-f0-9]{64}$/)
const included = readerPublication.parse(report.includedReaderDetail)
const final = readerPublication.parse(report.finalizedBffDetail)
const log = occurrence.parse(report.readerOccurrence)
assert.equal(report.deploymentQualification.verifiedExit, 0)
assert.equal(report.deploymentQualification.registry, final.registry)
assert.equal(report.deploymentQualification.chainId, final.chainId)
assert.equal(included.chainState, 'INCLUDED')
assert.equal(final.chainState, 'FINALIZED')
assert.equal(log.chainState, 'FINALIZED')
for (const details of [included, final]) {
  for (const key of [
    'publicationId',
    'transactionHash',
    'blockHash',
    'blockNumber',
    'publisher',
    'transport',
  ])
    assert.equal(details[key], log[key])
  assert.equal(details.logIndex, String(log.logIndex))
  assert.equal(details.transport, 'BLOB')
  assert.equal(details.directCall, true)
  assert.equal(details.verificationPending, false)
  assert.equal(details.availability, 'AVAILABLE')
  assert.equal(details.batchStatus, 'VALID')
  assert.equal(details.records.length, 1)
  const [record] = details.records
  assert.equal(record.eventId, report.consumer.eventId)
  assert.equal(record.result, 'VALID')
  assert.equal(record.authenticAuthorized, true)
  assert.equal(record.sequence, report.consumer.localCursor)
  assert.equal(record.recordIndex, log.recordIndex)
  assert.ok(
    details.observations.some(
      (item) =>
        item.source === 'network' &&
        item.outcome === 'AVAILABLE' &&
        item.sha256,
    ),
  )
}
const versioned = createHash('sha256')
  .update(Buffer.from(included.verifiedKzg.commitment.slice(2), 'hex'))
  .digest()
versioned[0] = 1
assert.equal(
  '0x' + versioned.toString('hex'),
  included.verifiedKzg.versionedHash,
)
assert.equal(
  included.announcedVersionedHash,
  included.verifiedKzg.versionedHash,
)
assert.ok(BigInt(log.finalityAnchor.blockNumber) >= BigInt(final.blockNumber))
assert.equal(report.consumer.ackState, 'ACKNOWLEDGED')
assert.equal(report.consumer.jobState, 'CREATED')
assert.equal(report.consumer.remoteCursor, report.consumer.localCursor)
if (report.retrievalRetry) {
  const retry = report.retrievalRetry
  assert.ok(
    Number.isInteger(retry.withheldSidecarRequests) &&
      retry.withheldSidecarRequests > 0,
  )
  const before = readerPublication.parse(retry.before)
  const after = readerPublication.parse(retry.after)
  const op = retrievalRetryOperation.parse(retry.operation)
  assert.equal(before.publicationId, log.publicationId)
  assert.equal(before.availability, 'UNAVAILABLE')
  assert.equal(before.verifiedKzg, undefined)
  const missing = before.observations.find(
    (row) => row.reason === 'SIDECAR_UNAVAILABLE',
  )
  assert.ok(missing)
  assert.equal(op.publicationId, before.publicationId)
  assert.equal(op.appId, before.appId)
  assert.equal(op.status, 'SUCCEEDED')
  assert.equal(op.source, 'network')
  assert.equal(op.result.outcome, 'RETRIEVED')
  assert.equal(op.result.batchStatus, 'VALID')
  assert.equal(op.result.generation, op.generation)
  for (const view of [after, included, final]) {
    assert.equal(view.lastOperationId, op.operationId)
    assert.equal(view.publicationId, op.publicationId)
    assert.deepEqual(view.verifiedKzg, after.verifiedKzg)
    assert.ok(
      view.observations.some(
        (row) =>
          row.generation === missing.generation &&
          row.reason === missing.reason,
      ),
    )
    assert.ok(
      view.observations.some(
        (row) =>
          row.generation === op.generation &&
          row.outcome === 'AVAILABLE' &&
          row.sha256,
      ),
    )
  }
}
if (process.argv[3] === '--json')
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
