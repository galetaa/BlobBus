import { z } from 'zod'
const hash = z.string().regex(/^0x[0-9a-f]{64}$/),
  addr = z.string().regex(/^0x[0-9a-f]{40}$/)
const decimal = z.string().regex(/^(0|[1-9][0-9]*)$/)
const uint64 = decimal.refine(
  (v) => v.length < 20 || (v.length === 20 && v <= '18446744073709551615'),
)
export const occurrence = z.strictObject({
  publicationId: z.uuid(),
  recordIndex: z.number().int().min(0).max(255),
  transport: z.enum(['BLOB', 'CALLDATA']),
  transactionHash: hash,
  blockHash: hash,
  blockNumber: uint64,
  logIndex: z.number().int().nonnegative(),
  chainState: z.enum(['INCLUDED', 'FINALIZED', 'ORPHANED']),
  availability: z.enum(['UNKNOWN', 'AVAILABLE', 'UNAVAILABLE', 'CORRUPT']),
  publisher: addr,
  observedAt: z.iso.datetime(),
  finalizedAt: z.iso.datetime().optional(),
  finalityAnchor: z
    .strictObject({
      blockHash: hash,
      blockNumber: uint64,
      sourceId: z.string().max(128),
    })
    .optional(),
})
export const readerEvent = z.strictObject({
  eventId: hash,
  laneId: hash,
  metadata: z.strictObject({
    protocolVersion: z.literal(1),
    chainId: decimal.max(78),
    registry: addr,
    appId: hash,
    streamId: hash,
    producer: addr,
    producerEpoch: uint64,
    sequence: uint64,
    previousEventId: hash,
    schemaId: hash,
    eventType: z.number().int().nonnegative().max(4294967295),
    createdAtMs: uint64,
    serviceClass: z.number().int().nonnegative().max(255),
  }),
  payloadHash: hash,
  verification: z.enum(['UNVERIFIED', 'VALID', 'INVALID', 'CONFLICT']),
  validationRevision: uint64,
  verifierVersion: z.string().max(128),
  manifestVersion: z.number().int().positive(),
  reasonCodes: z.array(z.string()).max(64),
  occurrences: z.array(occurrence).max(20),
  occurrencesTruncated: z.boolean(),
  contentAvailable: z.boolean(),
  payloadBytes: z.number().int().min(0).max(126972).optional(),
  schemaResult: z.enum(['UNCHECKED', 'VALID', 'INVALID']).optional(),
  authorizationResult: z
    .enum(['UNCHECKED', 'AUTHORIZED', 'UNAUTHORIZED'])
    .optional(),
  signatureEvidence: z
    .array(
      z.strictObject({
        signatureHash: hash,
        cryptoResult: z.enum(['UNVERIFIED', 'VALID', 'INVALID']),
      }),
    )
    .max(20),
  signatureEvidenceCount: uint64,
  signatureEvidenceTruncated: z.boolean(),
  readyForDelivery: z.boolean(),
  blockingReasons: z.array(z.string()).max(64),
  firstSeenAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  conflictId: z.uuid().optional(),
  requestId: z.string().min(1).max(128),
})

export const signatureEvidence = readerEvent.shape.signatureEvidence.element
export const eventSummary = z.strictObject({
  eventId: hash,
  laneId: hash,
  appId: hash,
  chainId: readerEvent.shape.metadata.shape.chainId,
  registry: addr,
  producer: addr,
  producerEpoch: uint64,
  streamId: hash,
  sequence: uint64,
  schemaId: hash,
  eventType: readerEvent.shape.metadata.shape.eventType,
  serviceClass: readerEvent.shape.metadata.shape.serviceClass,
  payloadBytes: z.number().int().min(0).max(126972),
  createdAtMs: uint64,
  firstSeenAt: z.iso.datetime(),
  verification: readerEvent.shape.verification,
  occurrenceCount: uint64,
  transports: z.array(occurrence.shape.transport).max(2),
  chainStates: z.array(occurrence.shape.chainState).max(3),
  availability: z.array(occurrence.shape.availability).max(4),
  batchStates: z
    .array(z.enum(['VALID', 'PARTIALLY_VALID', 'STRUCTURE_INVALID']))
    .max(3),
  blockingReasons: readerEvent.shape.blockingReasons,
})
export const evidenceFilters = {
  signatures: z.strictObject({
    signatureHash: hash.optional(),
    cryptoResult: signatureEvidence.shape.cryptoResult.optional(),
  }),
  occurrences: z.strictObject({
    txHash: hash.optional(),
    transport: occurrence.shape.transport.optional(),
    blockFrom: uint64.optional(),
    blockTo: uint64.optional(),
    chainState: occurrence.shape.chainState.optional(),
    availability: occurrence.shape.availability.optional(),
  }),
}

export const eventSearchFilters = evidenceFilters.occurrences.extend({
  eventId: hash.optional(),
  laneId: hash.optional(),
  streamId: hash.optional(),
  producer: addr.optional(),
  producerEpoch: uint64.optional(),
  sequenceFrom: uint64.optional(),
  sequenceTo: uint64.optional(),
  schemaId: hash.optional(),
  serviceClass: z.enum(['1', '2', '3']).optional(),
  verification: readerEvent.shape.verification.optional(),
  timeField: z
    .enum(['createdAt', 'firstSeenAt', 'includedAt', 'finalizedAt'])
    .optional(),
  timeFrom: z.iso.datetime().optional(),
  timeTo: z.iso.datetime().optional(),
})

export function unsupportedReaderFilter(error: z.ZodError) {
  return error.issues.some(
    (issue) =>
      issue.code === 'unrecognized_keys' ||
      (issue.code === 'invalid_value' && issue.path[0] === 'timeField'),
  )
}

function evidencePage<T extends z.ZodType>(item: T) {
  return z
    .strictObject({
      items: z.array(item).max(500),
      snapshot: z.strictObject({
        id: z.uuid(),
        createdAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
      }),
      totalMatched: uint64,
      hasMore: z.boolean(),
      nextCursor: z.string().min(1).max(256).optional(),
      requestId: z.string().min(1).max(128),
    })
    .refine(
      (page) =>
        page.hasMore === (page.nextCursor !== undefined) &&
        (!page.hasMore || page.items.length > 0) &&
        BigInt(page.totalMatched) >= BigInt(page.items.length),
    )
}
export const dlqFilters = eventSearchFilters.pick({
  laneId: true,
  eventId: true,
  sequenceFrom: true,
  sequenceTo: true,
})
export const deliveryFailure = z.strictObject({
  deliveryId: z.uuid(),
  subscriptionId: z.uuid(),
  appId: hash,
  chainId: decimal.max(78),
  eventId: hash,
  laneId: hash,
  sequence: uint64,
  replayGeneration: z.number().int().nonnegative(),
  totalAttempts: uint64,
  openedAt: z.iso.datetime(),
  reasonCode: z.enum([
    'TRANSIENT_HANDLER_ERROR',
    'LOCAL_STORAGE_ERROR',
    'VALIDATION_FAILED',
    'LEASE_EXPIRED',
  ]),
})
export const dlqPage = evidencePage(deliveryFailure)
export const eventSearchPage = evidencePage(eventSummary)
export const signaturePage = evidencePage(signatureEvidence)
export const occurrencePage = evidencePage(occurrence)

// Diagnostic content can carry canonically encoded records that failed validation.
const retainedBytes = z
  .string()
  .max(2 + 2 * 126972)
  .regex(/^0x(?:[0-9a-f]{2})*$/)
export const readerRecordContent = readerEvent
  .pick({
    eventId: true,
    laneId: true,
    metadata: true,
    payloadHash: true,
    verification: true,
    validationRevision: true,
    requestId: true,
  })
  .extend({
    payload: retainedBytes,
    signature: retainedBytes,
    signatureHash: hash,
  })

export const readerCheckpoint = z.strictObject({
  checkpointId: hash,
  laneId: hash,
  statement: z.strictObject({
    protocolVersion: z.literal(1),
    chainId: decimal.max(78),
    registry: addr,
    appId: hash,
    streamId: hash,
    producer: addr,
    producerEpoch: uint64,
    lastSequence: uint64,
    lastEventId: hash,
    issuedAtMs: uint64,
  }),
  authorization: z.enum(['AUTHORIZED', 'DENIED']),
  evidenceState: z.enum([
    'OBSERVED',
    'FINALIZED_UNRESOLVED',
    'SATISFIED',
    'CONFLICT',
    'ORPHANED',
  ]),
  chainState: occurrence.shape.chainState,
  verifiedThroughSequence: uint64,
  reasonCodes: z.array(z.string().max(64)).max(32),
  missingPositionRanges: z
    .array(z.strictObject({ firstSequence: uint64, lastSequence: uint64 }))
    .max(20),
  missingPositionRangesTruncated: z.boolean(),
  occurrences: z
    .array(
      occurrence
        .pick({
          publicationId: true,
          transactionHash: true,
          blockHash: true,
          blockNumber: true,
          logIndex: true,
          chainState: true,
        })
        .extend({ relayer: addr }),
    )
    .max(20),
  occurrencesTruncated: z.boolean(),
  requestId: z.string().min(1).max(128),
})

const laneHead = z.strictObject({ sequence: uint64, eventId: hash.optional() })
const conflictCandidate = z.strictObject({
  sequence: uint64,
  eventId: hash,
  signatureHash: hash,
})
export const readerLane = z.strictObject({
  laneId: hash,
  laneKey: readerEvent.shape.metadata.pick({
    chainId: true,
    registry: true,
    appId: true,
    producer: true,
    producerEpoch: true,
    streamId: true,
  }),
  readerHalted: z.boolean(),
  projection: z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('PENDING') }),
    z.strictObject({
      state: z.literal('CURRENT'),
      observed: laneHead,
      finalized: laneHead,
      firstGap: uint64.optional(),
    }),
  ]),
  conflictAt: uint64.optional(),
  conflicts: z
    .array(
      z.strictObject({
        conflictId: z.uuid(),
        sequence: uint64,
        kind: z.enum(['SAME_POSITION', 'PREDECESSOR_MISMATCH']),
        candidates: z.array(conflictCandidate).min(1).max(2),
      }),
    )
    .max(20),
  conflictsTruncated: z.boolean(),
  latestSatisfiedCheckpoint: z
    .strictObject({
      checkpointId: hash,
      lastSequence: uint64,
    })
    .optional(),
  subscriptionCursors: z
    .array(
      z.strictObject({
        subscriptionId: z.uuid(),
        lastAckedSequence: uint64,
        revision: uint64,
      }),
    )
    .max(20),
  subscriptionCursorsTruncated: z.boolean(),
  requestId: readerEvent.shape.requestId,
})

export const laneSearchFilters = eventSearchFilters
  .pick({
    laneId: true,
    streamId: true,
    producer: true,
    producerEpoch: true,
  })
  .extend({
    state: z.enum(['GAP', 'CONFLICT', 'PENDING', 'CURRENT']).optional(),
  })
const laneSequence = laneHead.pick({ sequence: true })
export const laneSummary = readerLane
  .pick({
    laneId: true,
    laneKey: true,
    readerHalted: true,
    conflictAt: true,
  })
  .extend({
    projection: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('PENDING') }),
      z.strictObject({
        state: z.literal('CURRENT'),
        observed: laneSequence,
        finalized: laneSequence,
        firstGap: uint64.optional(),
      }),
    ]),
  })
export const laneSearchPage = evidencePage(laneSummary)

export const retrievalReason = z.enum([
  'UNSUPPORTED_INTERNAL_CALL',
  'SOURCE_UNAVAILABLE',
  'TRANSACTION_UNAVAILABLE',
  'TX_BINDING_MISMATCH',
  'SLOT_BINDING_MISMATCH',
  'BEACON_BRANCH_UNAVAILABLE',
  'SIDECAR_UNAVAILABLE',
  'COMMITMENT_MISMATCH',
  'INVALID_BLOB_PROOF',
  'ARCHIVE_CORRUPT',
  'ARCHIVE_UNAVAILABLE',
  'ARCHIVE_MATERIAL_UNAVAILABLE',
  'ARCHIVE_MISSING',
  'CONSENSUS_UNAVAILABLE',
  'NO_RETRIEVAL_SOURCES',
  'BATCH_HASH_MISMATCH',
  'BLOCK_BINDING_MISMATCH',
  'INVALID_CHECKPOINT_CALL',
  'INVALID_CHECKPOINT_BINDING',
  'RETRIEVAL_ERROR',
])
export const retrievalSource = z.enum([
  'network',
  'archive/s3',
  'archive/secondary',
])
const archiveState = z.enum(['PENDING', 'IN_PROGRESS', 'RETRY', 'AVAILABLE'])
const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/)
export const readerPublication = z
  .strictObject({
    publicationId: z.uuid(),
    appId: hash,
    chainId: decimal.max(78),
    registry: addr,
    transport: z.enum(['CALLDATA', 'BLOB', 'CHECKPOINT']),
    publisher: addr,
    transactionHash: hash,
    transactionIndex: uint64,
    blockNumber: uint64,
    blockHash: hash,
    logIndex: uint64,
    observedAt: z.iso.datetime(),
    directCall: z.boolean(),
    chainState: occurrence.shape.chainState,
    availability: occurrence.shape.availability,
    verificationPending: z.boolean(),
    verifiedAt: z.iso.datetime().optional(),
    batchStatus: z
      .enum(['STRUCTURE_INVALID', 'VALID', 'PARTIALLY_VALID'])
      .optional(),
    batchHash: hash.optional(),
    retrySources: z.array(retrievalSource).max(3).optional(),
    lastOperationId: z.uuid().optional(),
    announcedVersionedHash: hash.optional(),
    verifiedKzg: z
      .strictObject({
        versionedHash: hash,
        commitment: z.string().regex(/^0x[0-9a-f]{96}$/),
        slot: uint64.optional(),
        blockBlobIndex: uint64.optional(),
      })
      .optional(),
    archiveCopy: z
      .strictObject({
        state: archiveState,
        attempts: uint64,
        reason: retrievalReason.optional(),
        objectSha256: sha256Digest.optional(),
        verifiedAt: z.iso.datetime().optional(),
      })
      .optional(),
    checkpointId: hash.optional(),
    checkpointAuthorization: z.enum(['AUTHORIZED', 'UNAUTHORIZED']).optional(),
    records: z
      .array(
        z.strictObject({
          recordIndex: z.int().min(0).max(255),
          eventId: hash,
          laneId: hash,
          sequence: uint64,
          result: z.enum([
            'VALID',
            'INVALID_FIELDS',
            'INVALID_SIGNATURE',
            'INVALID_SCHEMA',
            'PAYLOAD_TOO_LARGE',
            'UNAUTHORIZED_PRODUCER',
          ]),
          authenticAuthorized: z.boolean(),
        }),
      )
      .max(256),
    retrieval: z
      .strictObject({
        state: z.enum([
          'PENDING',
          'IN_PROGRESS',
          'DONE',
          'RETRY',
          'UNSUPPORTED',
        ]),
        generation: uint64,
        reason: retrievalReason.optional(),
        nextAttemptAt: z.iso.datetime().optional(),
      })
      .optional(),
    observations: z
      .array(
        z.strictObject({
          generation: uint64,
          sourceOrder: z.int().min(0).max(16),
          source: z.enum(['network', 'archive/s3', 'archive/secondary']),
          sourceId: z
            .string()
            .regex(/^[A-Za-z0-9_.-]{1,96}$/)
            .optional(),
          outcome: z.enum(['AVAILABLE', 'UNAVAILABLE', 'CORRUPT']),
          observedAt: z.iso.datetime(),
          reason: retrievalReason.optional(),
          sha256: sha256Digest.optional(),
          quarantine: z
            .strictObject({
              id: z.uuid(),
              kind: z.enum(['BLOB', 'MANIFEST', 'CALLDATA']),
            })
            .optional(),
        }),
      )
      .max(20),
    observationsTruncated: z.boolean(),
    requestId: readerEvent.shape.requestId,
  })
  .refine((v) =>
    v.transport === 'CHECKPOINT'
      ? !v.batchStatus && !v.records.length
      : v.verificationPending === (v.batchStatus === undefined),
  )
export const retrievalIssues = z.strictObject({
  requestId: readerEvent.shape.requestId,
  appId: hash,
  chainId: decimal.max(78),
  registry: addr,
  hasMore: z.boolean(),
  items: z
    .array(
      readerPublication
        .pick({
          publicationId: true,
          transport: true,
          blockNumber: true,
          chainState: true,
          availability: true,
          directCall: true,
          transactionHash: true,
        })
        .extend({
          reason: retrievalReason.optional(),
          archiveState: archiveState.optional(),
        }),
    )
    .max(50),
})

export const retrievalRetryRequest = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  source: retrievalSource.optional(),
  expectedGeneration: uint64.optional(),
})
export const retrievalRetryOperation = z.strictObject({
  operationId: z.uuid(),
  action: z.literal('RETRY_RETRIEVAL'),
  actorId: z.uuid(),
  publicationId: z.uuid(),
  appId: hash,
  source: retrievalSource.optional(),
  expectedGeneration: uint64.optional(),
  reason: z.string().min(1).max(500),
  status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED']),
  submittedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
  generation: uint64.optional(),
  statusUrl: z.string().max(200),
  result: z
    .strictObject({
      outcome: z.enum(['RETRIEVED', 'ALREADY_AVAILABLE']),
      availability: z.literal('AVAILABLE'),
      generation: uint64,
      batchStatus: readerPublication.shape.batchStatus,
    })
    .optional(),
  error: z
    .string()
    .regex(/^[A-Z_]{1,80}$/)
    .optional(),
  requestId: readerEvent.shape.requestId,
})

export const replayGeneration = z.number().int().min(0).max(2147483647)
export const deliveryReplayPreview = z.strictObject({
  appId: hash, subscriptionId: z.uuid(), deliveryId: z.uuid(), eventId: hash,
  laneId: hash, sequence: uint64, generation: replayGeneration, totalAttempts: uint64,
  state: z.enum(['LEASED','RETRY','DLQ','APPLIED']),
  lastFailure: deliveryFailure.shape.reasonCode.nullable(),
  blocker: z.enum(['READER_HALTED','REPLAY_BLOCKED','REPLAY_PENDING']).nullable(),
})
export const deliveryReplayRequest = z.strictObject({
  expectedGeneration: replayGeneration.optional(),
  reason: z.string().refine((v) => v.trim().length > 0 && [...v].length <= 500),
})
export const deliveryReplayOperation = z
  .strictObject({
    operationId: z.uuid(),
    action: z.literal('REPLAY_DELIVERY'),
    actorId: z.uuid(),
    appId: hash,
    subscriptionId: z.uuid(),
    deliveryId: z.uuid(),
    eventId: hash,
    laneId: hash,
    sequence: uint64,
    previousGeneration: z.number().int().nonnegative(),
    reason: deliveryReplayRequest.shape.reason,
    submittedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    requestId: readerEvent.shape.requestId,
    statusUrl: z.string().max(200),
    status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']),
    finishedAt: z.iso.datetime().optional(),
    result: z
      .strictObject({ replayGeneration: z.number().int().positive() })
      .optional(),
    error: z
      .enum(['REPLAY_EXPIRED', 'REPLAY_BLOCKED', 'READER_HALTED'])
      .optional(),
  })
  .refine((op) =>
    op.status === 'PENDING'
      ? !op.finishedAt && !op.error && !op.result
      : !!op.finishedAt &&
        (op.status === 'SUCCEEDED'
          ? !op.error &&
            op.result?.replayGeneration === op.previousGeneration + 1
          : !!op.error && !op.result),
  )
