import {
  checkpointFields,
  checkpointIdentity,
  checkpointMessage,
} from '@blobbus/config/checkpoint'
import { clientApiKey } from '@blobbus/config/api-key'
import {
  readerEvent,
  readerCheckpoint,
  readerRecordContent,
} from '@blobbus/config/reader-view'
import type { ApplicationManifest } from '@blobbus/config'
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
  readonly #key: string
  constructor(
    origin: string,
    key: string,
    readonly manifest: ApplicationManifest,
  ) {
    this.#origin = serviceOrigin(origin, key, 10000)
    this.#key = clientApiKey(key)
  }
  private async read(path: string, missing: string, content = false) {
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
      await r.body?.cancel()
      if (content && r.status === 403)
        throw new ReaderEventFailure(403, 'SCOPE_DENIED')
      if (r.status === 404) throw new ReaderEventFailure(404, missing)
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    return readJson(r, content ? 2 * 126972 + 8192 : 128 * 1024)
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
        true,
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
      hashPayload(Buffer.from(view.signature.slice(2), 'hex')) !== view.signatureHash ||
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
    return value
  }
}
