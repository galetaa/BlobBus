import { Readable } from 'node:stream'
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3'
import { z } from 'zod'
import { parseExactJson, sha256Hex } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { verifyElectraBlob } from '@blobbus/chain'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const versionedHash = z.string().regex(/^0x01[0-9a-f]{62}$/)
const proofHex = z.string().regex(/^0x[0-9a-f]{96}$/)
const context = z.strictObject({
  genesisHash: hash,
  registry: z.string().regex(/^0x[0-9a-f]{40}$/),
  appId: hash,
})
const manifest = z.strictObject({
  format: z.literal('BB-1/electra-blob/v1'),
  context,
  versionedHash,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.literal(131072),
  commitment: proofHex,
  proof: proofHex,
})
type Manifest = z.infer<typeof manifest>
export type ArchiveContext = z.infer<typeof context>
export interface QuarantineMaterial {
  kind: 'BLOB' | 'MANIFEST' | 'CALLDATA'
  bytes: Uint8Array
  commitment?: string
  proof?: string
  beaconCommitment?: string
}
export class ArchiveError extends Error {
  readonly #material: QuarantineMaterial | undefined
  get material() {
    return this.#material
  }

  constructor(
    readonly code:
      | 'ARCHIVE_UNAVAILABLE'
      | 'ARCHIVE_CORRUPT'
      | 'ARCHIVE_MISSING',
    readonly observedSha256?: string,
    material?: QuarantineMaterial,
  ) {
    super(code)
    this.#material = material
  }
}
const settings = z.strictObject({
  endpoint: z.url(),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  prefix: z
    .string()
    .regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/)
    .max(128),
  region: z.string().regex(/^[a-z0-9-]{1,64}$/),
})
const keys = z.strictObject({
  accessKeyId: z.string().min(1).max(128),
  secretAccessKey: z.string().min(1).max(512),
  sessionToken: z.string().min(1).max(12288).optional(),
})
function corruptBlob(
  bytes: Uint8Array,
  m: Manifest,
  digest = sha256Hex(bytes),
) {
  return new ArchiveError('ARCHIVE_CORRUPT', digest, {
    kind: 'BLOB',
    bytes,
    commitment: m.commitment,
    proof: m.proof,
  })
}
function corruptManifest(bytes: Uint8Array) {
  return new ArchiveError('ARCHIVE_CORRUPT', sha256Hex(bytes), {
    kind: 'MANIFEST',
    bytes,
  })
}
function digestOK(bytes: Uint8Array, m: Manifest) {
  const actual = sha256Hex(bytes)
  if (bytes.length !== m.byteLength || actual !== m.sha256)
    throw corruptBlob(bytes, m, actual)
}
function bindingOK(bytes: Uint8Array, m: Manifest) {
  try {
    verifyElectraBlob(
      bytes,
      Buffer.from(m.commitment.slice(2), 'hex'),
      Buffer.from(m.proof.slice(2), 'hex'),
      m.versionedHash,
    )
  } catch {
    throw corruptBlob(bytes, m)
  }
}
// Keys are derived locally. Manifests and application payloads cannot choose an endpoint or an object path.
export class BlobArchive {
  private readonly client: S3Client
  private readonly endpoint: string
  private readonly bucket: string
  private readonly root: string
  private readonly identity: ArchiveContext
  constructor(
    config: z.input<typeof settings>,
    credentials: z.input<typeof keys>,
    identity: ArchiveContext,
  ) {
    const s = settings.parse(config),
      url = new URL(s.endpoint)
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
    )
      throw new Error('INVALID_ARCHIVE_ENDPOINT')
    this.identity = context.parse(identity)
    this.endpoint = url.origin
    this.bucket = s.bucket
    this.root = [
      s.prefix,
      'v1',
      this.identity.genesisHash,
      this.identity.registry,
      this.identity.appId,
    ].join('/')
    keys.parse(credentials)
    this.client = new S3Client({
      endpoint: url.origin,
      region: s.region,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        ...(credentials.sessionToken
          ? { sessionToken: credentials.sessionToken }
          : {}),
      },
      forcePathStyle: true,
      maxAttempts: 3,
      followRegionRedirects: false,
    })
  }
  sharesBucket(other: BlobArchive) {
    return this.endpoint === other.endpoint && this.bucket === other.bucket
  }
  close() {
    this.client.destroy()
  }
  private async get(key: string, max: number) {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.root + '/' + key,
        }),
        { abortSignal: AbortSignal.timeout(10000) },
      )
      const body = response.Body
      if (!(body instanceof Readable))
        throw new ArchiveError('ARCHIVE_UNAVAILABLE')
      try {
        if (
          response.ContentLength === undefined ||
          response.ContentLength > max
        )
          throw new ArchiveError('ARCHIVE_CORRUPT')
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of body) {
          if (!Buffer.isBuffer(chunk)) throw new ArchiveError('ARCHIVE_CORRUPT')
          size += chunk.length
          if (size > max) throw new ArchiveError('ARCHIVE_CORRUPT')
          chunks.push(chunk)
        }
        if (size !== response.ContentLength)
          throw new ArchiveError('ARCHIVE_CORRUPT')
        return Buffer.concat(chunks, size)
      } finally {
        body.destroy()
      }
    } catch (e) {
      if (e instanceof ArchiveError) throw e
      if (e instanceof S3ServiceException && e.$metadata.httpStatusCode === 404)
        throw new ArchiveError('ARCHIVE_MISSING')
      throw new ArchiveError('ARCHIVE_UNAVAILABLE')
    }
  }
  private async putVerified(key: string, bytes: Buffer) {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.root + '/' + key,
          Body: bytes,
          IfNoneMatch: '*',
        }),
        { abortSignal: AbortSignal.timeout(10000) },
      )
    } catch (e) {
      if (
        !(e instanceof S3ServiceException && e.$metadata.httpStatusCode === 412)
      )
        throw new ArchiveError('ARCHIVE_UNAVAILABLE')
    }
    if (!(await this.get(key, bytes.length)).equals(bytes))
      throw new ArchiveError('ARCHIVE_CORRUPT')
  }
  async put(
    expectedHash: string,
    blob: Uint8Array,
    commitment: string,
    proof: string,
  ) {
    if (blob.byteLength !== 131072) throw new ArchiveError('ARCHIVE_CORRUPT')
    const bytes = Buffer.from(blob)
    const m = manifest.parse({
      format: 'BB-1/electra-blob/v1',
      context: this.identity,
      versionedHash: expectedHash,
      sha256: sha256Hex(bytes),
      byteLength: bytes.length,
      commitment,
      proof,
    })
    bindingOK(bytes, m)
    // Deterministic staging survives ambiguous PUTs. Readers discover only completed manifests.
    await this.putVerified('staging/' + m.sha256, bytes)
    await this.putVerified('objects/' + m.sha256, bytes)
    await this.putVerified(
      'manifests/' + m.versionedHash + '.json',
      Buffer.from(JSON.stringify(m)),
    )
    return m
  }
  async getBlob(expectedHash: string) {
    const id = versionedHash.parse(expectedHash)
    const raw = await this.get('manifests/' + id + '.json', 2048)
    let m: Manifest
    try {
      m = manifest.parse(parseExactJson(raw, 2048))
    } catch {
      throw corruptManifest(raw)
    }
    if (
      m.versionedHash !== id ||
      m.context.genesisHash !== this.identity.genesisHash ||
      m.context.registry !== this.identity.registry ||
      m.context.appId !== this.identity.appId
    )
      throw corruptManifest(raw)
    const bytes = await this.get('objects/' + m.sha256, m.byteLength)
    digestOK(bytes, m)
    bindingOK(bytes, m)
    return { bytes, manifest: m }
  }
}
export function openArchive(
  configFile: string,
  credentialFile: string,
  identity: ArchiveContext,
) {
  const config = settings.parse(
    parseExactJson(readBounded(configFile, 8192), 8192),
  )
  const credentials = keys.parse(
    parseExactJson(readBounded(credentialFile, 16384), 16384),
  )
  return new BlobArchive(config, credentials, identity)
}
