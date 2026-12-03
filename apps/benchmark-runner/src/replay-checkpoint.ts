import { createHash } from 'node:crypto'
import { serialize, deserialize } from 'node:v8'
import { verifyRecord, type Bytes32, type VerifiedRecord } from '@blobbus/protocol'
import { verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

type EngineKind = 'core' | 'research'
type Fields = Record<string, unknown>
type Component = readonly [instance: object, external: readonly string[]]

interface Replay {
  queue: { material: Map<Bytes32, VerifiedRecord> }
  sender: object
}

// Capture each own field except the explicitly externally supplied dependencies.
// Serializing all four components together preserves object identity: a queued
// timer and a lane point to the same event, and sender callbacks see that event.
function components(engine: Replay, calendar: object): Component[] {
  return [
    [engine, ['plan', 'model', 'trace', 'preset', 'blobExecutionGas', 'write',
      'tuning', 'policy', 'faults', 'clock', 'queue', 'sender', 'calendar']],
    [engine.queue, ['plan']],
    [engine.sender, ['plan', 'model', 'write', 'callbacks']],
    [calendar, []],
  ]
}

function fields([instance, external]: Component): Fields {
  return Object.fromEntries(Object.entries(instance).filter(([key]) => !external.includes(key)))
}

const format = 'blobbus-replay-state-v1'
const maxBytes = 512 * 1024 * 1024
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest()

function encode(value: unknown): Buffer {
  const raw = serialize(value)
  if (raw.length > maxBytes) throw Error('REPLAY_CHECKPOINT_SIZE_LIMIT')
  const data = zstdCompressSync(raw)
  return Buffer.concat([sha256(data), data])
}

function decode(bytes: Uint8Array) {
  if (bytes.length <= 32 || bytes.length > maxBytes) throw Error('INVALID_REPLAY_CHECKPOINT_SIZE')
  const data = bytes.subarray(32)
  if (!sha256(data).equals(bytes.subarray(0, 32))) throw Error('REPLAY_CHECKPOINT_HASH_MISMATCH')
  return deserialize(zstdDecompressSync(data, { maxOutputLength: maxBytes }))
}

// A training group can share up to 26 engines with identical signed inputs.
// Keep a single list of required IDs. The exact envelopes already reside in
// the committed cohort journal, including duplicate and invalid requests.
export class ReplayMaterial {
  private manifestSha256?: string
  private readonly required = new Set<Bytes32>()
  private readonly verified = new Map<Bytes32, VerifiedRecord>()

  reference(records: ReadonlyMap<Bytes32, VerifiedRecord>) {
    const references = new Map<Bytes32, null>()
    for (const id of records.keys()) {
      this.required.add(id)
      references.set(id, null)
    }
    return references
  }

  checkpoint(): Buffer {
    return encode({ format: 'blobbus-replay-material-v1', ids: this.required })
  }

  get(id: Bytes32, manifest: ApplicationManifest) {
    if (manifest.digest !== this.manifestSha256) throw Error('REPLAY_CHECKPOINT_MANIFEST_MISMATCH')
    const record = this.verified.get(id)
    if (!record) throw Error('MISSING_REPLAY_CHECKPOINT_RECORD')
    return record
  }

  static async open(bytes: Uint8Array, prefix: AsyncIterable<Buffer>, manifest: ApplicationManifest) {
    const state = decode(bytes)
    if (state?.format !== 'blobbus-replay-material-v1' || !(state.ids instanceof Set))
      throw Error('INVALID_REPLAY_CHECKPOINT_MATERIAL')
    const remaining = state.ids as Set<Bytes32>
    const material = new ReplayMaterial()
    material.manifestSha256 = manifest.digest
    if (!remaining.size) return material
    let tail: Buffer = Buffer.alloc(0)
    for await (const chunk of prefix) {
      const block = tail.length ? Buffer.concat([tail, chunk]) : chunk
      let start = 0
      for (let end = block.indexOf(10); end >= 0; end = block.indexOf(10, start)) {
        if (end - start > 65536) throw Error('REPLAY_CHECKPOINT_ENVELOPE_TOO_LARGE')
        const row = JSON.parse(block.toString('utf8', start, end))
        const id = row.envelope?.expectedEventId
        if ((row.kind === 'offered' || row.kind === 'preloaded') && remaining.has(id)) {
          const checked = await verifyEnvelope(row.envelope, manifest)
          if (checked.valid) {
            material.verified.set(id, checked.event)
            remaining.delete(id)
            if (!remaining.size) return material
          }
        }
        start = end + 1
      }
      tail = block.subarray(start)
      if (tail.length > 65536) throw Error('REPLAY_CHECKPOINT_ENVELOPE_TOO_LARGE')
    }
    throw Error('MISSING_REPLAY_CHECKPOINT_RECORD')
  }
}

export function checkpointReplay(kind: EngineKind, engine: Replay, calendar: object, material?: ReplayMaterial): Buffer {
  const state = components(engine, calendar).map(fields)
  if (material) state[1]!.material = material.reference(engine.queue.material)
  return encode({ format, kind, references: !!material, state })
}

function validateFields(template: Fields, saved: unknown): asserts saved is Fields {
  if (saved === null || typeof saved !== 'object' || Object.getPrototypeOf(saved) !== Object.prototype)
    throw Error('INVALID_REPLAY_CHECKPOINT_FIELDS')
  const entries = Object.entries(template)
  const data = saved as Fields
  if (Object.keys(data).length !== entries.length) throw Error('INVALID_REPLAY_CHECKPOINT_FIELDS')
  for (const [key, expected] of entries) {
    const value = data[key]
    if (!Object.hasOwn(data, key) || typeof value !== typeof expected ||
        (expected !== null && typeof expected === 'object' &&
          (value === null || Object.getPrototypeOf(value) !== Object.getPrototypeOf(expected))))
      throw Error('INVALID_REPLAY_CHECKPOINT_FIELDS')
  }
}

async function verifyMaterial(saved: unknown, manifest: ApplicationManifest) {
  if (!(saved instanceof Map)) throw Error('INVALID_REPLAY_CHECKPOINT_MATERIAL')
  // Verification brands are scoped to this process. Restore only via actual
  // signature recovery and the same schema and lane policy as live cohort input.
  for (const [id, value] of saved) {
    const { record, context, laneId } = value as VerifiedRecord
    if (context.chainId !== manifest.domain.chainId ||
        context.registry.toLowerCase() !== manifest.domain.verifyingContract ||
        context.appId !== manifest.appId)
      throw Error('REPLAY_CHECKPOINT_DOMAIN_MISMATCH')
    const result = await verifyRecord(context, record, manifest.policy)
    if (!result.valid || result.event.eventId !== id || result.event.laneId !== laneId)
      throw Error('INVALID_REPLAY_CHECKPOINT_MATERIAL')
    saved.set(id, result.event)
  }
}

// The campaign binds immutable plan, model, trace, tuning and runtime pins to
// this snapshot in its transaction. The caller supplies fresh instances with
// those same inputs and a writer positioned at the committed journal offsets.
export async function restoreReplay(
  kind: EngineKind, engine: Replay, calendar: object, bytes: Uint8Array, manifest: ApplicationManifest, material?: ReplayMaterial,
) {
  const saved = decode(bytes)
  const parts = components(engine, calendar)
  if (saved?.format !== format || saved.kind !== kind || saved.references !== !!material ||
      !Array.isArray(saved.state) || saved.state.length !== parts.length)
    throw Error('INVALID_REPLAY_CHECKPOINT_FORMAT')
  for (const [i, component] of parts.entries()) validateFields(fields(component), saved.state[i])
  if (material) {
    const pending = saved.state[1].material as Map<Bytes32, VerifiedRecord | null>
    for (const [id, value] of pending) {
      if (value !== null) throw Error('INVALID_REPLAY_CHECKPOINT_REFERENCE')
      pending.set(id, material.get(id, manifest))
    }
  } else {
    await verifyMaterial(saved.state[1].material, manifest)
  }
  for (const [i, [instance]] of parts.entries()) Object.assign(instance, saved.state[i])
}
