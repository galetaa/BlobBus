import { clientApiKey } from '@blobbus/config/api-key'
import { readerEvent } from '@blobbus/config/reader-view'
import type { ApplicationManifest } from '@blobbus/config'
import { bytes32 } from '@blobbus/protocol'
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
  async get(id: string) {
    const eventId = bytes32(id)
    let r: Response
    try {
      r = await fetch(this.#origin + '/v1/events/' + eventId, {
        headers: { authorization: 'Bearer ' + this.#key },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
    } catch {
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    if (!r.ok) {
      await r.body?.cancel()
      if (r.status === 404)
        throw new ReaderEventFailure(404, 'READER_EVENT_NOT_FOUND')
      throw new ReaderEventFailure(503, 'READER_UNAVAILABLE')
    }
    const value = readerEvent.parse(await readJson(r, 128 * 1024))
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
