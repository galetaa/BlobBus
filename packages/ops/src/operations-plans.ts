import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { storage } from './storage.ts'
import { currentActor, hash, type OperationsContext } from './operations-common.ts'
import { canonical } from './operations-canonical.ts'
export { canonical } from './operations-canonical.ts'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const envelope = z.strictObject({
  format: z.literal('blobbus-operator-plan-v1'), planId: digest,
  kind: z.enum(['identity-transition', 'reader-rebuild', 'attempt-replacement']),
  actorId: z.uuid(), appId: hash, origin: z.string(), profile: z.string(), createdAt: z.iso.datetime(), body: z.unknown(),
})
type Plan = z.infer<typeof envelope>
async function directory(context: OperationsContext) {
  const profile = z.enum(['local-demo', 'ci', 'local-full', 'testnet', 'prod-like', 'course-demo']).parse(context.profile)
  const path = resolve(process.env.BB_OPS_STATE_DIR ?? join(storage(profile).directory, 'operator'))
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error('UNSAFE_OPERATOR_STATE_DIRECTORY')
  return path
}
export async function privateDocument(path: string, maximum = 1048576) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > maximum)
      throw new Error('INVALID_SECRET_FILE')
    return parseExactJson(await file.readFile(), maximum)
  } finally { await file.close() }
}
export async function savePlan(context: OperationsContext, kind: Plan['kind'], body: unknown) {
  const user = await currentActor(context)
  const contents = { format: 'blobbus-operator-plan-v1' as const, kind, actorId: user.userId,
    appId: context.appId, origin: context.origin, profile: context.profile, createdAt: new Date().toISOString(),
    body: JSON.parse(JSON.stringify(body)) as unknown }
  const planId = createHash('sha256').update(canonical(contents)).digest('hex')
  const plan = envelope.parse({ ...contents, planId }), parent = await directory(context)
  const file = await open(join(parent, planId + '.json'), 'wx', 0o600)
  try { await file.writeFile(canonical(plan) + '\n'); await file.sync() } finally { await file.close() }
  const dir = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await dir.sync() } finally { await dir.close() }
  return plan
}
export async function readPlan(context: OperationsContext, id: string, kind: Plan['kind']) {
  const user = await currentActor(context), planId = digest.parse(id)
  const parsed = envelope.parse(await privateDocument(join(await directory(context), planId + '.json')))
  const { planId: stored, ...contents } = parsed
  if (stored !== planId || createHash('sha256').update(canonical(contents)).digest('hex') !== stored)
    throw new Error('OPERATOR_PLAN_INTEGRITY_FAILED')
  if (parsed.kind !== kind || parsed.appId !== context.appId || parsed.origin !== context.origin ||
      parsed.profile !== context.profile || parsed.actorId !== user.userId) throw new Error('SCOPE_DENIED')
  return parsed
}
