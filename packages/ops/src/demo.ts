import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { browserOrigin } from '@blobbus/config/gateway'
import { actorSchema, draftView, fields, revision } from '@blobbus/config/job-drafts'
import { consumerReceipt, publicationStatus } from '@blobbus/config/publication'
import { readApplication } from '@blobbus/config/files'
import { readJson } from '@blobbus/sdk/transport'
import { validateProfile } from './configuration.ts'
import type { Loaded } from './profile.ts'

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const sessionSchema = z.strictObject({ origin: z.string(), session: token })
const sessionView = actorSchema.omit({ id: true }).extend({ userId: z.uuid(), csrfToken: token })
const receipt = z.object({ draftId: z.uuid(), revision, operationId: z.uuid() })
const publishReceipt = receipt.extend({ eventId: fields.shape.appId })
const detail = z.object({ draft: draftView, publicationStatus: publicationStatus.optional() })
const scenarioSchema = z.enum(['happy-path', 'outbox'])
const journalSchema = z.strictObject({
  format: z.literal('blobbus-demo-v1'), runId: z.uuid(), scenario: scenarioSchema,
  origin: z.string(), appId: fields.shape.appId, actorId: z.uuid(),
  applicationSha256: z.string().regex(/^[a-f0-9]{64}$/),
  fields, createdAt: z.iso.datetime(),
})

export type DemoInput = {
  loaded: Loaded; origin: string; sessionFile: string; directory: string;
  runId: string; scenario: z.infer<typeof scenarioSchema>;
  timeoutMs?: number; pollMs?: number; dryRun?: boolean;
}
export function demoError(error: unknown) {
  return error instanceof Error && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message)
    ? error.message : 'DEMO_DEPENDENCY_UNAVAILABLE'
}
async function privateJson(path: string, maximum: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > maximum)
      throw new Error('UNSAFE_DEMO_FILE')
    return parseExactJson(await file.readFile(), maximum)
  } finally { await file.close() }
}
async function persist(directory: string, name: string, data: unknown) {
  const stage = join(directory, '.demo-' + randomUUID()), file = await open(stage, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(data, null, 2) + '\n'); await file.sync() }
  finally { await file.close() }
  try {
    await rename(stage, join(directory, name))
    const parent = await open(directory, 'r')
    try { await parent.sync() } finally { await parent.close() }
  } finally { await rm(stage, { force: true }) }
}
function commandKey(runId: string, actorId: string, origin: string, phase: string, body: unknown) {
  const bytes = createHash('sha256').update(JSON.stringify(['BB-1/demo', runId, actorId, origin, phase, body])).digest()
  bytes[6] = (bytes[6]! & 0x0f) | 0x80; bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex').slice(0, 32)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

/** Exercises the installed application through its authenticated BFF. No fixture
 * receipt or direct database write can turn a local outbox run into chain proof. */
export async function runDemo(input: DemoInput) {
  const runId = z.uuid().parse(input.runId).toLowerCase(), scenario = scenarioSchema.parse(input.scenario)
  const timeoutMs = z.number().int().min(1000).max(3600000).parse(input.timeoutMs ?? 1800000)
  const pollMs = z.number().int().min(250).max(10000).parse(input.pollMs ?? 1000)
  const { config, directory: base } = input.loaded
  if (scenario === 'happy-path' && (config.chain.mode !== 'local-electra' || !config.producerDelivery || !config.publisherSender || !config.consumer))
    throw new Error('HAPPY_PATH_REQUIRES_COMPLETE_PRIVATE_CHAIN')
  if (!['local-demo', 'local-full'].includes(config.profile)) throw new Error('DEMO_REQUIRES_LOCAL_PROFILE')
  const manifest = readApplication(resolve(base, config.application.manifest), config.application.sha256, resolve(base, config.application.schemas))
  const profile = browserOrigin(input.origin, config.profile === 'local-demo')
  const access = sessionSchema.parse(await privateJson(input.sessionFile, 4096))
  if (access.origin !== profile.origin) throw new Error('PROFILE_ORIGIN_MISMATCH')
  // Live mode checks the deployment, chain, fork and registry before creating work.
  await validateProfile(input.loaded)
  async function request(path: string, method = 'GET', body?: unknown, key?: string): Promise<unknown> {
    const response = await fetch(profile.origin + '/bff/v1/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: {
        cookie: profile.cookie + '=' + access.session,
        ...(body === undefined ? {} : { origin: profile.origin, 'content-type': 'application/json', 'x-csrf-token': csrf! }),
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const result = await readJson(response, 65536)
    if (!response.ok) {
      const parsed = z.object({ error: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{2,80}$/) }) }).safeParse(result)
      throw new Error(parsed.success ? parsed.data.error.code : 'DEMO_BFF_UNAVAILABLE')
    }
    return result
  }
  const actor = sessionView.parse(await request('auth/session'))
  const csrf = actor.csrfToken
  const required = ['jobs:read', 'jobs:write', 'jobs:publish', ...(scenario === 'happy-path' ? ['events:read', 'deliveries:read'] : [])]
  if (!['owner', 'operator'].includes(actor.role) || !actor.appIds.includes(manifest.appId) || required.some(scope => !actor.scopes.includes(scope)))
    throw new Error('DEMO_SCOPE_DENIED')
  const remote = z.object({ appId: fields.shape.appId, chainId: z.string(), registry: fields.shape.producer, lanes: z.array(z.unknown()) }).parse(await request('jobs/catalog'))
  if (remote.appId !== manifest.appId || remote.chainId !== String(manifest.domain.chainId) || remote.registry !== manifest.domain.verifyingContract ||
    JSON.stringify(remote.lanes) !== JSON.stringify(manifest.lanes)) throw new Error('DEMO_APPLICATION_MISMATCH')
  const candidates = manifest.lanes.flatMap(lane => actor.jobGrants.flatMap(grant =>
    grant.appId === manifest.appId && grant.producer === lane.producer && grant.producerEpoch === lane.producerEpoch && grant.streamIds.includes(lane.streamId)
      ? lane.serviceClasses.filter(serviceClass => grant.serviceClasses.includes(serviceClass)).map(serviceClass => ({ producer: lane.producer, producerEpoch: lane.producerEpoch, streamId: lane.streamId, serviceClass })) : []))
  const lane = candidates.find(candidate => candidate.serviceClass === 2) ?? candidates[0]
  if (!lane) throw new Error('DEMO_LANE_GRANT_REQUIRED')
  const planned = fields.parse({ ...lane, appId: manifest.appId, jobId: 'demo-' + runId, title: 'Проверка полного пути события',
    executorId: 'demo-executor', requestedUnits: '1', taskDigest: '0x' + createHash('sha256').update('BB-1/demo-task/' + runId).digest('hex') })
  if (input.dryRun) return { state: 'PREVIEW', runId, scenario, appId: manifest.appId, jobId: planned.jobId, mutations: ['CREATE_DRAFT', 'UPDATE_DRAFT', 'PUBLISH_ONCE'], chainMode: config.chain.mode }
  const directory = resolve(input.directory)
  await mkdir(directory, { mode: 0o700, recursive: true })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error('UNSAFE_DEMO_DIRECTORY')
  let lock
  try { lock = await open(join(directory, runId + '.lock'), 'wx', 0o600) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('DEMO_RUN_LOCKED_REVIEW_BEFORE_RESUME'); throw error }
  const startedAt = new Date().toISOString()
  try {
    await lock.writeFile(JSON.stringify({ runId, processId: process.pid, startedAt }) + '\n'); await lock.sync()
    let journal: z.infer<typeof journalSchema>
    try {
      journal = journalSchema.parse(await privateJson(join(directory, runId + '.json'), 16384))
      if (journal.runId !== runId || journal.origin !== profile.origin || journal.scenario !== scenario || journal.actorId !== actor.userId || journal.applicationSha256 !== manifest.digest || journal.appId !== manifest.appId)
        throw new Error('DEMO_RESUME_CONTEXT_MISMATCH')
      if (!manifest.authorizesLane(journal.fields.producer, journal.fields.producerEpoch, journal.fields.streamId, journal.fields.serviceClass)) throw new Error('DEMO_LANE_GRANT_REQUIRED')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      journal = journalSchema.parse({ format: 'blobbus-demo-v1', runId, scenario, origin: profile.origin, appId: manifest.appId, actorId: actor.userId, applicationSha256: manifest.digest, fields: planned, createdAt: startedAt })
      // The durable command identity precedes the first side effect. A lost HTTP
      // response is recovered by replaying exactly the same idempotency key/body.
      await persist(directory, runId + '.json', journal)
    }
    const createKey = commandKey(runId, actor.userId, profile.origin, 'create', journal.fields)
    const created = receipt.parse(await request('jobs/drafts', 'POST', journal.fields, createKey))
    const path = 'jobs/drafts/' + created.draftId
    const change = { expectedRevision: created.revision, reason: 'Демонстрация изменения перед публикацией', changes: { title: 'Событие готово к доставке' } }
    const updateKey = commandKey(runId, actor.userId, profile.origin, 'update', change)
    const changed = receipt.parse(await request(path, 'PATCH', change, updateKey))
    if (changed.draftId !== created.draftId) throw new Error('DEMO_COMMAND_IDENTITY_MISMATCH')
    const publish = { expectedRevision: changed.revision, reason: 'Демонстрация однократной публикации' }
    const publishKey = commandKey(runId, actor.userId, profile.origin, 'publish', publish)
    const published = publishReceipt.parse(await request(path + '/publish', 'POST', publish, publishKey))
    const replayed = publishReceipt.parse(await request(path + '/publish', 'POST', publish, publishKey))
    if (published.draftId !== created.draftId || replayed.eventId !== published.eventId || replayed.operationId !== published.operationId || replayed.draftId !== created.draftId)
      throw new Error('DEMO_PUBLICATION_IDENTITY_MISMATCH')
    const result = { format: 'blobbus-demo-result-v1', runId, scenario, startedAt, appId: manifest.appId, jobId: journal.fields.jobId,
      draftId: created.draftId, eventId: published.eventId, operations: { create: created.operationId, update: changed.operationId, publish: published.operationId },
      idempotencyKeys: { create: createKey, update: updateKey, publish: publishKey }, idempotentReplayVerified: true }
    const until = Date.now() + timeoutMs
    for (;;) {
      const current = detail.parse(await request(path))
      if (current.draft.state !== 'PUBLISHED' || current.draft.publishedEventId !== published.eventId || current.draft.jobId !== journal.fields.jobId || !current.publicationStatus)
        throw new Error('DEMO_PUBLICATION_STATE_MISMATCH')
      let observed: Record<string, unknown> & { state: 'PASSED' | 'WAITING' }
      if (scenario === 'outbox') observed = { state: 'PASSED', evidenceScope: 'LOCAL_DURABLE_PUBLICATION', publicationStatus: current.publicationStatus }
      else {
        const consumer = consumerReceipt.parse(await request(path + '/consumer'))
        if (consumer.state === 'NOT_CONFIGURED') throw new Error('DEMO_CONSUMER_NOT_CONFIGURED')
        if (consumer.state === 'APPLIED' && (consumer.eventId !== published.eventId || consumer.jobState !== 'CREATED')) throw new Error('DEMO_CONSUMER_IDENTITY_MISMATCH')
        observed = { state: consumer.state === 'APPLIED' && consumer.acknowledged ? 'PASSED' : 'WAITING', evidenceScope: 'PRIVATE_CHAIN_AND_CONSUMER', publicationStatus: current.publicationStatus, consumer }
      }
      const report = { ...result, ...observed, observedAt: new Date().toISOString() }
      await persist(directory, runId + '.result.json', report)
      if (observed.state === 'PASSED' || Date.now() >= until) return report
      await delay(Math.min(pollMs, Math.max(0, until - Date.now())))
    }
  } catch (error) {
    await persist(directory, runId + '.failure.json', { format: 'blobbus-demo-failure-v1', runId, scenario, startedAt, observedAt: new Date().toISOString(), state: 'UNRESOLVED', code: demoError(error), recovery: 'REPLAY_SAME_RUN_ID' })
    throw error
  } finally { await lock.close(); await rm(join(directory, runId + '.lock'), { force: true }) }
}
