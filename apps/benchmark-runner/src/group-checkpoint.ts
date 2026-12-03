import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import type { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { ReplayMaterial } from './replay-checkpoint.js'
import { deserialize, serialize } from 'node:v8'
import { z } from 'zod'
import { loadApplicationManifest } from '@blobbus/config'
import type { cohort } from './cohort.js'
import type { CohortCheckpointFile } from './cohort-checkpoint.js'
import { cohortPrefix, Journal, type JournalFrontier } from './core-journal.js'
import { json } from './core-profile.js'
import { syncDirectory } from './core-stop.js'
import { digest } from './plan.js'

type Entry = ReturnType<typeof cohort> extends AsyncGenerator<infer T> ? T : never
export type CohortHeader = Extract<Entry, { kind: 'manifest' }>
export function applicationFromHeader(entry: CohortHeader) {
  return loadApplicationManifest(Buffer.from(JSON.stringify(entry.application) + '\n'), entry.manifestSha256,
    new Map([[entry.application.schemas[0]!.file, Buffer.from(entry.schemaFileUtf8)]]))
}

interface Frontier {
  header: CohortHeader
  offered: number
  lastAt: number
  inputDigest: string
  cursor?: CohortCheckpointFile
  drainAt?: number
}
interface StoredState extends Frontier { journals: JournalFrontier[] }
interface Engine {
  checkpoint(material: ReplayMaterial): Buffer
  restore(bytes: Uint8Array, application: ReturnType<typeof loadApplicationManifest>, material: ReplayMaterial): Promise<void>
}
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const artifact = z.object({ bytes: z.number().int().nonnegative(), sha256: sha })
const indexSchema = z.strictObject({
  version: z.literal('bb1-group-checkpoint-v1'), generation: z.uuid(),
  manifestSha256: sha, invocationSha256: sha, node: z.string(),
  previousGeneration: z.uuid().nullable(), workerSha256: sha, modelTimeMs: z.number().int().nonnegative(),
  savedAt: z.iso.datetime(), pauseRequested: z.boolean(),
  offered: z.number().int().nonnegative(), phase: z.enum(['GENERATING','DRAINING']),
  state: artifact, material: artifact, models: z.array(artifact),
})
type Artifact = z.infer<typeof artifact>

export function publishJson(dir: string, name: string, value: unknown) {
  const temp = join(dir, '.' + name + '-' + randomUUID())
  writeFileSync(temp, json(value) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  renameSync(temp, join(dir, name))
  syncDirectory(dir)
}

function writePart(path: string, bytes: Buffer): Artifact {
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true })
  return { bytes: bytes.length, sha256: digest(bytes) }
}
function readPart(path: string, part: Artifact) {
  if (statSync(path).size !== part.bytes) throw Error('GROUP_CHECKPOINT_SIZE_MISMATCH')
  const bytes = readFileSync(path)
  if (digest(bytes) !== part.sha256) throw Error('GROUP_CHECKPOINT_DIGEST_MISMATCH')
  return bytes
}

export class PausedCheckpoint extends Error {
  constructor(readonly directory: string, readonly offered: number) { super('PAUSED_CHECKPOINTED') }
}

// A generation is immutable. One synced rename commits the model, generator
// and every gzip frontier together, including their as-yet-uncompressed rows.
export class GroupCheckpoint {
  private history?: DatabaseSync
  private index?: z.infer<typeof indexSchema>
  readonly saved?: StoredState
  private nextSave = 0
  private readonly manifestSha256: string
  private readonly invocationSha256: string
  private readonly marker: string
  constructor(readonly dir: string, control: string, manifest: unknown, args: string[]) {
    if (control !== resolve(control)) throw Error('INVALID_CAMPAIGN_CONTROL_DIR')
    this.marker = join(control, 'pause.request')
    this.manifestSha256 = digest(json(manifest) + '\n')
    this.invocationSha256 = digest(json(args))
    if (existsSync(dir)) {
      if (existsSync(join(dir, 'result.json')) || existsSync(join(dir, 'failure.json')))
        throw Error('GROUP_ALREADY_TERMINAL')
      const index = this.index = indexSchema.parse(JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8')))
      if (index.node !== process.version || index.manifestSha256 !== this.manifestSha256 ||
          index.invocationSha256 !== this.invocationSha256 ||
          digest(readFileSync(join(dir, 'manifest.json'))) !== this.manifestSha256)
        throw Error('GROUP_CHECKPOINT_INPUT_MISMATCH')
      this.saved = deserialize(readPart(join(this.generation(index.generation), 'state.bin'), index.state)) as StoredState
      this.nextSave = performance.now() + 60000
    }
  }
  private generation(id: string) { return join(this.dir, '.checkpoint-' + id) }
  openDirectory() {
    if (!this.saved) {
      mkdirSync(this.dir, { mode: 0o700 })
      syncDirectory(dirname(this.dir))
    }
  }
  recordProgress(value: unknown) {
    if (!this.history) {
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
      this.history = new DatabaseSync(join(this.dir, 'progress-history.sqlite'))
      this.history.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      if (this.history.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal' ||
          this.history.prepare('PRAGMA synchronous').get()?.synchronous !== 2)
        throw Error('UNSAFE_PROGRESS_DURABILITY')
      this.history.exec('CREATE TABLE IF NOT EXISTS samples (id INTEGER PRIMARY KEY, json_gzip BLOB NOT NULL)')
    }
    this.history.prepare('INSERT INTO samples(json_gzip) VALUES (?)').run(gzipSync(json(value) + '\n'))
  }
  close() {
    this.history?.close()
  }
  recoverable() { return existsSync(join(this.dir, 'checkpoint.json')) }
  due() { return performance.now() >= this.nextSave || existsSync(this.marker) }
  resumeCursor() {
    const saved = this.saved
    if (saved?.cursor) return { ...saved.cursor, prefix: cohortPrefix(this.dir, saved.journals[0]!) }
  }
  async openJournals(names: string[], files: Journal[]) {
    if (this.saved && this.saved.journals.length !== names.length) throw Error('GROUP_JOURNAL_COUNT_MISMATCH')
    for (const [i, name] of names.entries()) {
      const file = name + '.jsonl.gz'
      files.push(this.saved ? await Journal.reopen(this.dir, file, this.saved.journals[i]!) : new Journal(file, this.dir))
    }
  }
  async restore(engines: Map<string, Engine>, header: CohortHeader) {
    if (!this.index) return
    if (engines.size !== this.index.models.length) throw Error('GROUP_MODEL_COUNT_MISMATCH')
    const application = applicationFromHeader(header)
    const location = this.generation(this.index.generation)
    const material = await ReplayMaterial.open(readPart(join(location, 'material.bin'), this.index.material),
      cohortPrefix(this.dir, this.saved!.journals[0]!), application)
    let i = 0
    for (const engine of engines.values()) {
      const bytes = readPart(join(this.generation(this.index.generation), 'model-' + i), this.index.models[i]!)
      await engine.restore(bytes, application, material)
      i++
    }
  }
  save(state: Frontier, files: Journal[], engines: Map<string, Engine>): 'continue' {
    const generation = randomUUID(), path = this.generation(generation)
    mkdirSync(path, { mode: 0o700 })
    const journals = files.map(file => file.checkpoint())
    const part = writePart(join(path, 'state.bin'), serialize({ ...state, journals }))
    const material = new ReplayMaterial()
    const models: Artifact[] = []
    for (const engine of engines.values())
      models.push(writePart(join(path, 'model-' + models.length), engine.checkpoint(material)))
    const materialPart = writePart(join(path, 'material.bin'), material.checkpoint())
    syncDirectory(path)
    const previous = this.index
    this.index = { version: 'bb1-group-checkpoint-v1', generation,
      manifestSha256: this.manifestSha256, invocationSha256: this.invocationSha256, node: process.version,
      previousGeneration: previous?.generation ?? null, modelTimeMs: state.drainAt ?? state.lastAt,
      workerSha256: digest(readFileSync(join(this.dir, 'worker.json'))), savedAt: new Date().toISOString(), pauseRequested: existsSync(this.marker),
      offered: state.offered, phase: state.cursor ? 'GENERATING' : 'DRAINING', state: part, material: materialPart, models }
    publishJson(this.dir, 'checkpoint.json', this.index)
    if (previous) rmSync(this.generation(previous.generation), { recursive: true })
    this.nextSave = performance.now() + 60000
    if (this.index.pauseRequested) throw new PausedCheckpoint(this.dir, state.offered)
    return 'continue'
  }
  retire() {
    if (!this.index) return
    rmSync(join(this.dir, 'checkpoint.json'))
    rmSync(this.generation(this.index.generation), { recursive: true })
    syncDirectory(this.dir)
  }
}
