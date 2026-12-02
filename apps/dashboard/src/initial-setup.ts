import { timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import type { DashboardAuth } from './auth.js'
import { AuthError, loginName, password } from './password.js'
import { bootstrapProfile } from './users.js'

const request = z.strictObject({
  setupCode: z.string().regex(/^[a-f0-9]{64}$/),
  login: loginName,
  displayName: bootstrapProfile.shape.displayName,
  password,
  allowPublishing: z.boolean(),
})
const ownerScopes = [
  'jobs:read', 'jobs:write', 'jobs:publish', 'events:read', 'events:publish',
  'payload:read', 'checkpoints:publish', 'deliveries:read', 'benchmarks:read',
  'benchmarks:import', 'operations:read', 'config:read', 'scheduler:operate',
]

/** The setup key is an installation secret, never part of public UI metadata. */
export async function readSetupKey(filename: string | undefined) {
  if (filename === undefined) return undefined
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 || info.size !== 64)
      throw new Error('INVALID_SETUP_KEY_FILE')
    const bytes = Buffer.alloc(65)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== 64) throw new Error('INVALID_SETUP_KEY_FILE')
    const text = bytes.subarray(0, bytesRead).toString('utf8')
    if (!/^[a-f0-9]{64}$/.test(text)) throw new Error('INVALID_SETUP_KEY_FILE')
    return Buffer.from(text, 'hex')
  } finally {
    await file.close()
  }
}

export class InitialSetup {
  readonly #key: Buffer | undefined
  constructor(readonly auth: DashboardAuth, key?: Buffer) {
    if (key && key.length !== 32) throw new Error('INVALID_SETUP_KEY')
    this.#key = key ? Buffer.from(key) : undefined
  }
  private grants() {
    const groups = new Map<string, {
      appId: string; producer: string; producerEpoch: string;
      streamIds: string[]; serviceClasses: number[]
    }>()
    for (const lane of this.auth.manifest.lanes) {
      if (process.env.BB_JOB_PRODUCER && lane.producer !== process.env.BB_JOB_PRODUCER) continue
      const classes = [...lane.serviceClasses].sort()
      const base = JSON.stringify([lane.producer, lane.producerEpoch, classes])
      let suffix = 0
      while ((groups.get(base + ':' + suffix)?.streamIds.length ?? 0) >= 100)
        suffix++
      const key = base + ':' + suffix
      const group = groups.get(key) ?? {
        appId: this.auth.manifest.appId, producer: lane.producer,
        producerEpoch: lane.producerEpoch, streamIds: [], serviceClasses: classes,
      }
      group.streamIds.push(lane.streamId)
      groups.set(key, group)
    }
    return [...groups.values()]
  }
  async status() {
    return {
      state: await this.auth.hasOwner() ? 'COMPLETE' as const
        : this.#key ? 'REQUIRED' as const : 'DISABLED' as const,
      canEnablePublishing: this.grants().length <= 100,
    }
  }
  async create(input: unknown, peer: string) {
    if (await this.auth.hasOwner()) throw new AuthError(409, 'OWNER_EXISTS')
    if (!this.#key) throw new AuthError(503, 'SETUP_DISABLED')
    await this.auth.allowSetup(peer)
    const form = request.parse(input)
    if (!timingSafeEqual(Buffer.from(form.setupCode, 'hex'), this.#key))
      throw new AuthError(403, 'SETUP_CODE_INVALID')
    const grants = form.allowPublishing ? this.grants() : []
    if (grants.length > 100) throw new AuthError(422, 'SETUP_GRANT_LIMIT')
    // App, role, scopes and lanes are fixed by this server, never supplied by the browser.
    // The existing transaction lock is also shared with the CLI bootstrap path.
    await this.auth.bootstrap({
      login: form.login, displayName: form.displayName,
      appIds: [this.auth.manifest.appId], scopes: ownerScopes, jobGrants: grants,
    }, form.password)
    return { created: true as const, login: form.login }
  }
}
