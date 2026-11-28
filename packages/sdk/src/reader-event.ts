import {
  checkpointFields,
  checkpointIdentity,
  checkpointMessage,
} from '@blobbus/config/checkpoint'
import { clientApiKey } from '@blobbus/config/api-key'
import { readerEvent, readerCheckpoint } from '@blobbus/config/reader-view'
import type { ApplicationManifest } from '@blobbus/config'
import { bytes32, deriveLaneId } from '@blobbus/protocol'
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
  private async read(path: string, missing: string) {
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
      if (r.status === 404) throw new ReaderEventFailure(404, missing)
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    return readJson(r, 128 * 1024)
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
