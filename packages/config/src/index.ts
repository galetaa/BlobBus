import { createHash } from 'node:crypto'
import { Ajv, type ValidateFunction } from 'ajv'
import { z } from 'zod'
import {
  address,
  bytes32,
  domain,
  MAX_PAYLOAD_BYTES,
  schemaIdFromExactBytes,
  uint64,
  uint256,
  type Domain,
  type EventFields,
  type RecordPolicy,
} from '@blobbus/protocol'
import { parseExactJson } from './json.js'
export { parseExactJson } from './json.js'

const nonzeroHash = z
  .string()
  .transform(bytes32)
  .refine((v) => BigInt(v) !== 0n)
const nonzeroAddress = z
  .string()
  .transform(address)
  .refine((v) => BigInt(v) !== 0n)
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const grant = z.strictObject({
  producer: nonzeroAddress,
  producerEpoch: z.string().transform(uint64),
  streamId: nonzeroHash,
  serviceClasses: z
    .array(z.union([z.literal(1), z.literal(2), z.literal(3)]))
    .min(1)
    .max(3),
})
const schemaRef = z.strictObject({
  eventType: z.number().int().min(0).max(0xffffffff),
  schemaId: nonzeroHash,
  sha256,
  file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.json$/),
})
const application = z.strictObject({
  manifestVersion: z.number().int().positive().default(1),
  protocolVersion: z.literal(1),
  codecVersion: z.literal(1),
  domainName: z.literal('BlobBus'),
  domainVersion: z.literal('1'),
  chainId: z.string().transform(uint256),
  registry: nonzeroAddress,
  appId: nonzeroHash,
  allowedProducerEpochs: z.array(grant).max(1024),
  schemas: z.array(schemaRef).min(1).max(256),
})
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
function isUint64(value: string): boolean {
  try {
    uint64(value)
    return true
  } catch {
    return false
  }
}
function laneKey(producer: string, epoch: string, stream: string) {
  return [producer, epoch, stream].join('/')
}

export function loadApplicationManifest(
  bytes: Uint8Array,
  expectedSha256: string,
  schemaFiles: ReadonlyMap<string, Uint8Array>,
) {
  if (bytes.length > 1_048_576 || sha256Hex(bytes) !== expectedSha256)
    throw new Error('Application manifest digest mismatch')
  const app = application.parse(parseExactJson(bytes, 1_048_576))
  const signingDomain = Object.freeze(domain(app.chainId, app.registry))
  const grants = new Map<string, ReadonlySet<number>>()
  for (const entry of app.allowedProducerEpochs) {
    const key = laneKey(entry.producer, entry.producerEpoch, entry.streamId)
    const classes = new Set(entry.serviceClasses)
    if (grants.has(key) || classes.size !== entry.serviceClasses.length)
      throw new RangeError('Duplicate producer grant')
    grants.set(key, classes)
  }
  const ajv = new Ajv({
    strict: true,
    ownProperties: true,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
  })
  // The representation is inside the hashed schema, so switching between
  // JSON and raw octets changes schemaId and requires a new signature.
  ajv.addKeyword({
    keyword: 'x-blobbus-payload',
    schemaType: 'string',
    metaSchema: { const: 'octet-array-v1' },
    valid: true,
  })
  ajv.addFormat('uint64-decimal', isUint64)
  ajv.addFormat(
    'positive-uint64-decimal',
    (v: string) => v !== '0' && isUint64(v),
  )
  const schemas = new Map<
    number,
    {
      id: ReturnType<typeof bytes32>
      octets: boolean
      validate: ValidateFunction
    }
  >()
  for (const ref of app.schemas) {
    const content = schemaFiles.get(ref.file)
    if (
      !content ||
      content.length > 131072 ||
      sha256Hex(content) !== ref.sha256 ||
      schemaIdFromExactBytes(content) !== ref.schemaId
    ) {
      throw new Error('Schema bytes do not match manifest')
    }
    if (schemas.has(ref.eventType)) throw new Error('Duplicate event type')
    const schema = parseExactJson(content, 131072)
    if (!schema || typeof schema !== 'object' || Array.isArray(schema))
      throw new RangeError('Invalid schema document')
    schemas.set(ref.eventType, {
      id: ref.schemaId,
      octets:
        'x-blobbus-payload' in schema &&
        schema['x-blobbus-payload'] === 'octet-array-v1',
      validate: ajv.compile(schema),
    })
  }
  const policy: RecordPolicy = Object.freeze({
    authorizesProducer(fields: EventFields, signing: Domain) {
      return (
        fields.appId === app.appId &&
        signing.chainId === signingDomain.chainId &&
        signing.verifyingContract === signingDomain.verifyingContract &&
        grants
          .get(
            laneKey(
              fields.producer,
              String(fields.producerEpoch),
              fields.streamId,
            ),
          )
          ?.has(fields.serviceClass) === true
      )
    },
    acceptsSchema(fields: EventFields, payload: Uint8Array) {
      const entry = schemas.get(fields.eventType)
      if (
        !entry ||
        fields.appId !== app.appId ||
        fields.schemaId !== entry.id ||
        payload.length > MAX_PAYLOAD_BYTES
      )
        return false
      try {
        return (
          entry.validate(
            entry.octets
              ? Array.from(payload)
              : parseExactJson(payload, MAX_PAYLOAD_BYTES),
          ) === true
        )
      } catch {
        return false
      }
    },
  })
  return Object.freeze({
    digest: expectedSha256,
    manifestVersion: app.manifestVersion,
    domain: signingDomain,
    appId: app.appId,
    lanes: Object.freeze(
      app.allowedProducerEpochs.map((l) =>
        Object.freeze({
          ...l,
          serviceClasses: Object.freeze([...l.serviceClasses]),
        }),
      ),
    ),
    policy,
    authorizesLane(
      producer: string,
      epoch: string,
      streamId: string,
      serviceClass?: number,
    ) {
      const allowed = grants.get(laneKey(producer, epoch, streamId))
      return (
        allowed !== undefined &&
        (serviceClass === undefined || allowed.has(serviceClass))
      )
    },
    schemaId(eventType: number) {
      const entry = schemas.get(eventType)
      if (!entry) throw new RangeError('Unregistered event type')
      return entry.id
    },
  })
}
export type ApplicationManifest = ReturnType<typeof loadApplicationManifest>
export {
  publishEventSchema,
  verifyEnvelope,
  type PublishEventRequest,
} from './envelope.js'
