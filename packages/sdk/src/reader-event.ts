import { tracedFetch as fetch } from '@blobbus/observability/tracing'
import {
  checkpointFields,
  checkpointIdentity,
  checkpointMessage,
} from '@blobbus/config/checkpoint'
import { z } from 'zod'
import { clientApiKey } from '@blobbus/config/api-key'
import {
  deliveryReplayRequest,
  deliveryReplayPreview,
  deliveryReplayOperation,
  dlqFilters,
  dlqPage,
  readerEvent,
  readerPublication,
  retrievalIssues,
  retrievalRetryRequest,
  retrievalRetryOperation,
  readerCheckpoint,
  readerLane,
  laneSummary,
  laneSearchFilters,
  laneSearchPage,
  readerRecordContent,
  evidenceFilters,
  eventSearchFilters,
  eventSearchPage,
  signaturePage,
  occurrencePage,
} from '@blobbus/config/reader-view'
import { sha256Hex, type ApplicationManifest } from '@blobbus/config'
import { readerRecoveryOperation, readerRecoveryRequest, readerRecoveryState } from '@blobbus/config/reader-recovery'
import {
  address,
  bytes32,
  deriveLaneId,
  hashEvent,
  hashPayload,
} from '@blobbus/protocol'
import { readJson, serviceOrigin } from './transport.js'
export class ReaderEventFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}
export class ReaderEventClient {
  readonly #origin: string
  readonly #controlKey: string | undefined
  readonly #key: string
  constructor(
    origin: string,
    key: string,
    readonly manifest: ApplicationManifest,
    controlKey?: string,
  ) {
    this.#origin = serviceOrigin(origin, key, 10000)
    this.#key = clientApiKey(key)
    this.#controlKey = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .parse(controlKey)
  }
  async notifications(last: string | undefined, signal: AbortSignal) {
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + this.#key,
      accept: 'text/event-stream',
    }
    if (last !== undefined) headers['Last-Event-ID'] = last
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), 10000)
    try {
      const response = await fetch(
        this.#origin + '/v1/notifications?appId=' + this.manifest.appId,
        {
          headers,
          signal: AbortSignal.any([timeout.signal, signal]),
          redirect: 'error',
        },
      )
      if (
        response.status === 200 &&
        response.body &&
        response.headers.get('content-type')?.split(';')[0] ===
          'text/event-stream'
      )
        return response.body
      await response.body?.cancel()
      if (response.status === 409)
        throw new ReaderEventFailure(409, 'SSE_RESYNC_REQUIRED')
      if (response.status === 429)
        throw new ReaderEventFailure(429, 'RATE_LIMITED')
      if (response.status === 403)
        throw new ReaderEventFailure(403, 'SCOPE_DENIED')
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    } catch (error) {
      if (error instanceof ReaderEventFailure) throw error
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    } finally {
      clearTimeout(timer)
    }
  }
  private async read(
    path: string,
    missing: string,
    mode: 'metadata' | 'content' | 'page' = 'metadata',
  ) {
    let r: Response
    try {
      r = await fetch(this.#origin + path, {
        headers: { authorization: 'Bearer ' + this.#key },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
    } catch {
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    if (!r.ok) {
      if (mode === 'page') {
        const expected: Record<string, number> = {
          INVALID_REQUEST: 400,
          UNSUPPORTED_FILTER: 400,
          INVALID_CURSOR: 400,
          CURSOR_CONTEXT_MISMATCH: 409,
          CURSOR_EXPIRED: 410,
          FILTER_TOO_BROAD: 422,
          SNAPSHOT_LIMIT: 429,
          SNAPSHOT_BUILD_BUSY: 503,
          SCOPE_DENIED: 403,
        }
        const body = await readJson(r, 4096).catch(() => undefined)
        const code = z
          .object({ error: z.object({ code: z.string() }) })
          .safeParse(body).data?.error.code
        if (
          code &&
          Object.hasOwn(expected, code) &&
          expected[code] === r.status
        )
          throw new ReaderEventFailure(r.status, code)
        if (r.status === 404) throw new ReaderEventFailure(404, missing)
        throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
      }
      await r.body?.cancel()
      if (r.status === 403) throw new ReaderEventFailure(403, 'SCOPE_DENIED')
      if (r.status === 404) throw new ReaderEventFailure(404, missing)
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    return readJson(
      r,
      mode === 'page'
        ? 1024 * 1024
        : mode === 'content'
          ? 2 * 126972 + 8192
          : 128 * 1024,
    )
  }
  private pageParams(
    limit: number | undefined,
    cursor: string | undefined,
    filters: Record<string, string | undefined>,
  ) {
    z.number().int().min(1).max(500).optional().parse(limit)
    z.string().min(1).max(180).optional().parse(cursor)
    const params = new URLSearchParams({ appId: this.manifest.appId })
    for (const [name, value] of Object.entries(filters))
      if (value !== undefined) params.set(name, value)
    if (limit !== undefined) params.set('limit', String(limit))
    if (cursor !== undefined) params.set('cursor', cursor)
    return params
  }
  async listEvents(
    limit?: number,
    cursor?: string,
    filters: Record<string, string | undefined> = {},
  ) {
    const params = this.pageParams(
      limit,
      cursor,
      eventSearchFilters.parse(filters),
    )
    const page = eventSearchPage.parse(
      await this.read('/v1/events?' + params, 'READER_EVENT_NOT_FOUND', 'page'),
    )
    if (
      page.items.some(
        (row) =>
          row.appId !== this.manifest.appId ||
          row.chainId !== String(this.manifest.domain.chainId) ||
          row.registry !== this.manifest.domain.verifyingContract,
      )
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    return page
  }
  async getEvidencePage(
    id: string,
    resource: 'signatures' | 'occurrences',
    limit?: number,
    cursor?: string,
    filters: Record<string, string | undefined> = {},
  ) {
    z.enum(['signatures', 'occurrences']).parse(resource)
    const params = this.pageParams(
      limit,
      cursor,
      evidenceFilters[resource].parse(filters),
    )
    const result = await this.read(
      '/v1/events/' + bytes32(id) + '/' + resource + '?' + params,
      'READER_EVENT_NOT_FOUND',
      'page',
    )
    return (resource === 'signatures' ? signaturePage : occurrencePage).parse(
      result,
    )
  }
  private checkLaneIdentity(view: z.infer<typeof laneSummary>) {
    const key = view.laneKey
    if (
      key.appId !== this.manifest.appId ||
      key.chainId !== String(this.manifest.domain.chainId) ||
      key.registry !== this.manifest.domain.verifyingContract ||
      deriveLaneId(this.manifest.domain, {
        appId: bytes32(key.appId),
        streamId: bytes32(key.streamId),
        producer: address(key.producer),
        producerEpoch: BigInt(key.producerEpoch),
      }) !== view.laneId
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
  }
  async listLanes(
    limit?: number,
    cursor?: string,
    filters: Record<string, string | undefined> = {},
  ) {
    const params = this.pageParams(
      limit,
      cursor,
      laneSearchFilters.parse(filters),
    )
    const result = laneSearchPage.safeParse(
      await this.read('/v1/lanes?' + params, 'READER_LANE_NOT_FOUND', 'page'),
    )
    if (!result.success)
      throw new ReaderEventFailure(503, 'READER_LANE_MISMATCH')
    for (const lane of result.data.items) this.checkLaneIdentity(lane)
    return result.data
  }
  async listDlq(
    subscription: string,
    limit?: number,
    cursor?: string,
    filters: Record<string, string | undefined> = {},
  ) {
    const id = z.uuid().parse(subscription).toLowerCase()
    const params = this.pageParams(limit, cursor, dlqFilters.parse(filters))
    const page = dlqPage.parse(
      await this.read(
        '/v1/subscriptions/' + id + '/dlq?' + params,
        'SUBSCRIPTION_NOT_FOUND',
        'page',
      ),
    )
    if (page.items.some((item) => item.subscriptionId !== id || item.appId !== this.manifest.appId || item.chainId !== String(this.manifest.domain.chainId)))
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    return page
  }
  async getLane(id: string) {
    const laneId = bytes32(id)
    const result = readerLane.safeParse(
      await this.read('/v1/lanes/' + laneId, 'READER_LANE_NOT_FOUND'),
    )
    if (!result.success)
      throw new ReaderEventFailure(503, 'READER_LANE_MISMATCH')
    const view = result.data
    if (view.laneId !== laneId)
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    this.checkLaneIdentity(view)
    return view
  }
  async retryRetrieval(
    session: string,
    id: string,
    key: string,
    body: unknown,
  ) {
    const publication = z.uuid().parse(id).toLowerCase()
    const request = retrievalRetryRequest.parse(body)
    const op = await this.readerControl(
      retrievalRetryOperation,session,
      'publications/' + publication + '/retrieval-retries',
      {
        key: z.uuid().parse(key),
        body: request,
      },
    )
    if (
      op.publicationId !== publication ||
      op.source !== request.source ||
      op.reason !== request.reason ||
      op.expectedGeneration !== request.expectedGeneration
    )
      throw new ReaderEventFailure(503, 'OUTCOME_UNKNOWN')
    return op
  }
  async retrievalOperation(session: string, id: string) {
    const operation = z.uuid().parse(id).toLowerCase()
    const op = await this.readerControl(retrievalRetryOperation,session, 'operations/' + operation)
    if (op.operationId !== operation)
      throw new ReaderEventFailure(503, 'READER_CONTROL_UNAVAILABLE')
    return op
  }
  async recoveryState(session: string) {
    return this.readerControl(readerRecoveryState, session, 'recovery-state')
  }
  async submitRecovery(session: string, key: string, body: unknown) {
    const request = readerRecoveryRequest.parse(body)
    const operation = await this.readerControl(readerRecoveryOperation, session, 'recoveries', { key: z.uuid().parse(key), body: request })
    if (operation.action !== request.action || operation.expectedRevision !== request.expectedRevision || operation.fromBlock !== request.fromBlock ||
        operation.toBlock !== request.toBlock || operation.laneId !== request.laneId || operation.reason !== request.reason)
      throw new ReaderEventFailure(503, 'OUTCOME_UNKNOWN')
    return operation
  }
  async recoveryOperation(session: string, id: string) {
    const expected = z.uuid().parse(id).toLowerCase(), operation = await this.readerControl(readerRecoveryOperation, session, 'operations/' + expected)
    if (operation.operationId !== expected) throw new ReaderEventFailure(503, 'READER_CONTROL_UNAVAILABLE')
    return operation
  }
  async previewReplay(session: string, subscription: string, delivery: string) {
    const sub = z.uuid().parse(subscription).toLowerCase(), id = z.uuid().parse(delivery).toLowerCase()
    const head = await this.readerControl(deliveryReplayPreview, session, 'subscriptions/'+sub+'/dlq/'+id+'/replay-preview', undefined, true)
    if (head.subscriptionId !== sub || head.deliveryId !== id) throw new ReaderEventFailure(503,'READER_CONTROL_UNAVAILABLE')
    return head
  }
  async replayDelivery(session:string, subscription:string, delivery:string, key:string, body:unknown) {
    const sub=z.uuid().parse(subscription).toLowerCase(), id=z.uuid().parse(delivery).toLowerCase()
    const request=deliveryReplayRequest.parse(body)
    const op=await this.readerControl(deliveryReplayOperation,session,'subscriptions/'+sub+'/dlq/'+id+'/replays',{key:z.uuid().parse(key), body:request})
    if(op.subscriptionId!==sub || op.deliveryId!==id || op.reason!==request.reason || (request.expectedGeneration !== undefined && op.previousGeneration !== request.expectedGeneration)) throw new ReaderEventFailure(503,'OUTCOME_UNKNOWN')
    return op
  }
  async deliveryOperation(session:string, id:string) {
    const operation=z.uuid().parse(id).toLowerCase()
    const op=await this.readerControl(deliveryReplayOperation,session,'operations/'+operation)
    if(op.operationId!==operation) throw new ReaderEventFailure(503,'READER_CONTROL_UNAVAILABLE')
    return op
  }
  private async readerControl<T extends {appId:string;statusUrl?:string;operationId?:string}>(
    schema:z.ZodType<T>, session: string,
    path: string,
    command?: { key: string; body: z.infer<typeof retrievalRetryRequest> | z.infer<typeof deliveryReplayRequest> | z.infer<typeof readerRecoveryRequest> },
    subscriptionRead = false,
  ) {
    if (!this.#controlKey)
      throw new ReaderEventFailure(503, 'READER_CONTROL_UNAVAILABLE')
    const failure = command ? 'OUTCOME_UNKNOWN' : 'READER_CONTROL_UNAVAILABLE'
    try {
      const response = await fetch(this.#origin + '/v1/control/' + path, {
        method: command ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: 'Bearer ' + this.#controlKey,
          'x-bb-session': session,
          ...(subscriptionRead ? { 'x-bb-subscription-authorization': 'Bearer ' + this.#key } : {}),
          ...(command
            ? {
                'idempotency-key': command.key,
                'content-type': 'application/json',
              }
            : {}),
        },
        ...(command ? { body: JSON.stringify(command.body) } : {}),
      })
      const body = await readJson(response, 8192)
      if (!response.ok) {
        const code = z
          .object({ error: z.object({ code: z.string() }) })
          .safeParse(body).data?.error.code
        const statuses: Record<string, number> = {
          INVALID_REQUEST: 400,
          SESSION_INVALID: 401,
          SCOPE_DENIED: 403,
          NOT_FOUND: 404,
          READER_HALTED: 503,
          DELIVERY_NOT_FOUND: 404,
          REPLAY_PENDING: 409,
          REVISION_CONFLICT: 409,
          REPLAY_BLOCKED: 409,
          RETRIEVAL_NOT_ELIGIBLE: 409,
          RETRIEVAL_RETRY_PENDING: 409,
          IDEMPOTENCY_KEY_REUSED: 409,
          SOURCE_NOT_CONFIGURED: 422,
          RECOVERY_PENDING: 409,
          RECOVERY_RANGE_NOT_FINALIZED: 409,
          READER_LANE_NOT_FOUND: 404,
          READER_LANE_NOT_GAPPED: 409,
          RECOVERY_CONFLICT_RETAINED: 409,
        }
        if (
          code &&
          Object.hasOwn(statuses, code) &&
          statuses[code] === response.status
        )
          throw new ReaderEventFailure(response.status, code)
        throw new ReaderEventFailure(503, failure)
      }
      const op = schema.parse(body)
      if (
        op.appId !== this.manifest.appId ||
        (op.operationId !== undefined && op.statusUrl !== '/v1/control/operations/' + op.operationId)
      )
        throw new ReaderEventFailure(503, failure)
      return op
    } catch (error) {
      if (error instanceof ReaderEventFailure) throw error
      throw new ReaderEventFailure(503, failure)
    }
  }
  async retrievalIssues() {
    const result = retrievalIssues.safeParse(
      await this.read(
        '/v1/control/retrieval-issues',
        'READER_PUBLICATION_NOT_FOUND',
      ),
    )
    if (!result.success)
      throw new ReaderEventFailure(503, 'READER_PUBLICATION_MISMATCH')
    const view = result.data
    if (
      view.appId !== this.manifest.appId ||
      view.chainId !== String(this.manifest.domain.chainId) ||
      view.registry !== this.manifest.domain.verifyingContract
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    return view
  }
  async getPublication(id: string) {
    const publicationId = z.uuid().parse(id).toLowerCase()
    const parsed = readerPublication.safeParse(
      await this.read(
        '/v1/publications/' + publicationId,
        'READER_PUBLICATION_NOT_FOUND',
      ),
    )
    if (!parsed.success)
      throw new ReaderEventFailure(503, 'READER_PUBLICATION_MISMATCH')
    const view = parsed.data
    if (
      view.publicationId !== publicationId ||
      view.appId !== this.manifest.appId ||
      view.chainId !== String(this.manifest.domain.chainId) ||
      view.registry !== this.manifest.domain.verifyingContract
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    if (view.verifiedKzg) {
      const commitment = Buffer.from(
        view.verifiedKzg.commitment.slice(2),
        'hex',
      )
      const versionedHash = '0x01' + sha256Hex(commitment).slice(2)
      if (
        view.transport !== 'BLOB' ||
        versionedHash !== view.verifiedKzg.versionedHash ||
        versionedHash !== view.announcedVersionedHash
      )
        throw new ReaderEventFailure(503, 'READER_PUBLICATION_MISMATCH')
    }
    return view
  }
  async getCheckpoint(id: string) {
    const checkpointId = bytes32(id)
    const view = readerCheckpoint.parse(
      await this.read(
        '/v1/checkpoints/' + checkpointId,
        'CHECKPOINT_NOT_FOUND',
      ),
    )
    const cp = checkpointFields.parse(view.statement)
    if (
      cp.chainId !== String(this.manifest.domain.chainId) ||
      cp.registry !== this.manifest.domain.verifyingContract ||
      cp.appId !== this.manifest.appId ||
      checkpointIdentity(cp) !== checkpointId ||
      view.checkpointId !== checkpointId ||
      view.laneId !== deriveLaneId(this.manifest.domain, checkpointMessage(cp))
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    return view
  }
  async getContent(id: string, signatureHash?: string) {
    const eventId = bytes32(id)
    const target =
      signatureHash === undefined
        ? ''
        : '?signatureHash=' + bytes32(signatureHash)
    const result = readerRecordContent.safeParse(
      await this.read(
        '/v1/events/' + eventId + '/content' + target,
        'READER_CONTENT_NOT_FOUND',
        'content',
      ),
    )
    if (!result.success)
      throw new ReaderEventFailure(503, 'READER_CONTENT_MISMATCH')
    const view = result.data
    const m = view.metadata
    const domain = this.manifest.domain
    const fields = {
      appId: bytes32(m.appId),
      producer: address(m.producer),
      producerEpoch: BigInt(m.producerEpoch),
      streamId: bytes32(m.streamId),
      previousEventId: bytes32(m.previousEventId),
      sequence: BigInt(m.sequence),
      schemaId: bytes32(m.schemaId),
      eventType: m.eventType,
      createdAtMs: BigInt(m.createdAtMs),
      serviceClass: m.serviceClass,
      payloadHash: hashPayload(Buffer.from(view.payload.slice(2), 'hex')),
    }
    if (
      m.appId !== this.manifest.appId ||
      m.registry !== domain.verifyingContract ||
      m.chainId !== String(domain.chainId)
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    if (
      view.eventId !== eventId ||
      hashEvent(domain, fields) !== eventId ||
      deriveLaneId(domain, fields) !== view.laneId ||
      fields.payloadHash !== view.payloadHash ||
      hashPayload(Buffer.from(view.signature.slice(2), 'hex')) !==
        view.signatureHash ||
      (signatureHash !== undefined && signatureHash !== view.signatureHash)
    )
      throw new ReaderEventFailure(503, 'READER_CONTENT_MISMATCH')
    return view
  }
  async get(id: string) {
    const eventId = bytes32(id)
    const value = readerEvent.parse(
      await this.read('/v1/events/' + eventId, 'READER_EVENT_NOT_FOUND'),
    )
    if (
      value.eventId !== eventId ||
      value.metadata.appId !== this.manifest.appId ||
      value.metadata.registry !== this.manifest.domain.verifyingContract ||
      value.metadata.chainId !== String(this.manifest.domain.chainId)
    )
      throw new ReaderEventFailure(503, 'READER_DOMAIN_MISMATCH')
    const m = value.metadata
    const fields = {
      appId: bytes32(m.appId),
      producer: address(m.producer),
      producerEpoch: BigInt(m.producerEpoch),
      streamId: bytes32(m.streamId),
      previousEventId: bytes32(m.previousEventId),
      sequence: BigInt(m.sequence),
      schemaId: bytes32(m.schemaId),
      eventType: m.eventType,
      createdAtMs: BigInt(m.createdAtMs),
      serviceClass: m.serviceClass,
      payloadHash: bytes32(value.payloadHash),
    }
    if (
      hashEvent(this.manifest.domain, fields) !== eventId ||
      deriveLaneId(this.manifest.domain, fields) !== value.laneId
    )
      throw new ReaderEventFailure(503, 'READER_EVENT_MISMATCH')
    return value
  }
}
