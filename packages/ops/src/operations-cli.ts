import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseExactJson } from '@blobbus/config'
import { readApplication } from '@blobbus/config/files'
import { Failure, loadProfile } from './profile.ts'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { browserOrigin } from '@blobbus/config/gateway'
import {
  deliveryReplayOperation,
  deliveryReplayPreview,
  deliveryReplayRequest,
  replayGeneration,
} from '@blobbus/config/reader-view'
import { readJson } from '@blobbus/sdk/transport'
import { actor as operatorActor } from './operations-common.ts'
import { remoteOperationCommand } from './operations-remote.ts'
import { localOperationCommand } from './operations-local.ts'
import { identityOperationCommand } from './operations-identity.ts'
import { publisherOperationCommand } from './operations-publisher.ts'
import { backupOperationCommand } from './operations-backup.ts'
import { readerOperationCommand } from './operations-reader.ts'
import { rebuildOperationCommand } from './operations-rebuild.ts'

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const savedSession = z.strictObject({ origin: z.string(), session: token })
const credentials = z.strictObject({
  origin: z.string(),
  login: z.string().min(1).max(128),
  password: z.string().min(1).max(1024),
})
const actor = z.object({
  userId: z.uuid(),
  csrfToken: token,
  appIds: z.array(z.string()),
})
const uuid = z.uuid().transform((id) => id.toLowerCase())
const args = process.argv.slice(2)
if (args[0] === '--') args.shift()
const profileArgs: string[] = []
const commandArgs = args.filter((arg, index) => {
  if (
    arg === '--profile' ||
    arg === '--config' ||
    /^--(?:profile|config)=/.test(arg)
  ) {
    profileArgs.push(arg)
    return false
  }
  if (['--profile', '--config'].includes(args[index - 1] ?? '')) {
    profileArgs.push(arg)
    return false
  }
  return true
})
const resource = commandArgs.shift()
const action = commandArgs[0]?.startsWith('--') ? undefined : commandArgs.shift()
const flags = commandArgs
let deployment: { origin: string; appId: string; profile: string }
let operationId: string | undefined
let commandDigest: string | undefined
const sessionFile = process.env.BB_OPS_SESSION_FILE
const safeCode = /^[A-Z][A-Z_]{1,63}$/

function options(strings: string[], booleans: string[] = []) {
  const spec: Record<string, { type: 'string' | 'boolean' }> = {}
  spec.json = { type: 'boolean' }
  for (const key of strings) spec[key] = { type: 'string' }
  for (const key of booleans) spec[key] = { type: 'boolean' }
  const { values, tokens } = parseArgs({
    args: flags,
    options: spec,
    tokens: true,
  })
  if (Object.keys(values).length !== tokens.length)
    throw new Error('INVALID_ARGUMENTS')
  return values
}

async function privateJson(path: string) {
  const fd = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const s = await fd.stat()
    if (
      !s.isFile() ||
      s.uid !== process.getuid?.() ||
      (s.mode & 0o077) !== 0 ||
      s.size > 4096
    )
      throw new Error('INVALID_SECRET_FILE')
    return parseExactJson(await fd.readFile(), 4096)
  } finally {
    await fd.close()
  }
}

type Access = { origin: string; session?: string }
async function request(
  access: Access,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  if (access.origin !== deployment.origin)
    throw new Failure(2, 'PROFILE_ORIGIN_MISMATCH')
  const profile = browserOrigin(
    access.origin,
    deployment.profile === 'local-demo',
  )
  const response = await fetch(profile.origin + '/bff/v1/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      ...(access.session
        ? { cookie: profile.cookie + '=' + access.session }
        : {}),
      ...(body === undefined
        ? {}
        : { 'content-type': 'application/json', origin: profile.origin }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (response.status === 204) return { body: null, response }
  const result = await readJson(response, 65536)
  if (!response.ok) {
    const code = z
      .object({ error: z.object({ code: z.string().regex(safeCode) }) })
      .safeParse(result)
    throw Object.assign(new Error(code.success ? code.data.error.code : 'BFF_UNAVAILABLE'), { httpStatus: response.status })
  }
  return { body: result, response }
}

async function login(file: string) {
  const opts = options(['credentials-file'])
  const input = credentials.parse(
    await privateJson(z.string().parse(opts['credentials-file'])),
  )
  const profile = browserOrigin(
    input.origin,
    deployment.profile === 'local-demo',
  )
  // Reserve the local session file before creating a server session.
  const fd = await open(file, 'wx', 0o600)
  try {
    const { body, response } = await request(profile, 'auth/login', {
      login: input.login,
      password: input.password,
    })
    const user = actor.parse(body)
    const pair = response.headers
      .getSetCookie()
      .map((v) => v.split(';', 1)[0])
      .find((v) => v?.startsWith(profile.cookie + '='))
    const session = token.parse(pair?.slice(profile.cookie.length + 1))
    await fd.writeFile(
      JSON.stringify({ origin: profile.origin, session }),
      'utf8',
    )
    await fd.sync()
    return { state: 'AUTHENTICATED', userId: user.userId }
  } catch (err) {
    await unlink(file)
    throw err
  } finally {
    await fd.close()
  }
}

function replayCommand(
  origin: string,
  actorId: string,
  subscription: string,
  delivery: string,
  generation: number,
  reason: string,
) {
  // Stable UUIDv8 for a single generation, actor and command, including after an unknown response.
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'BB-1/delivery-replay',
        origin,
        actorId,
        deployment.appId,
        subscription,
        delivery,
        generation,
        reason,
      ]),
    )
    .digest()
  const commandDigest = digest.toString('hex')
  digest[6] = (digest[6]! & 0x0f) | 0x80
  digest[8] = (digest[8]! & 0x3f) | 0x80
  const hex = digest.toString('hex').slice(0, 32)
  const key = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
  return { key, commandDigest }
}

async function run() {
  const { config, directory } = loadProfile(profileArgs)
  const application = config.application
  const manifest = readApplication(
    resolve(directory, application.manifest),
    application.sha256,
    resolve(directory, application.schemas),
  )
  deployment = {
    profile: config.profile,
    appId: manifest.appId,
    origin:
      process.env.BB_PUBLIC_ORIGIN ?? 'http://127.0.0.1:' + config.gatewayPort,
  }
  if (!sessionFile) throw new Failure(2, 'SESSION_FILE_REQUIRED')
  if (resource === 'session' && action === 'login') return login(sessionFile)
  const access = savedSession.parse(await privateJson(sessionFile))
  if (resource === 'session' && action === 'logout') {
    options([])
    const current = actor.parse((await request(access, 'auth/session')).body)
    await request(
      access,
      'auth/logout',
      {},
      { 'x-csrf-token': current.csrfToken },
    )
    await unlink(sessionFile)
    return { state: 'LOGGED_OUT' }
  }
  const operationContext = {
    ...deployment,
    request: async (path: string, body?: unknown, headers?: Record<string, string>) => (await request(access, path, body, headers)).body,
    current: async () => operatorActor.parse((await request(access, 'auth/session')).body),
    operation: (id: string) => { operationId = id },
    command: (digest: string) => { commandDigest = digest },
  }
  const localContext = { ...operationContext, loaded: { config, directory }, manifest }
  const publisher = await publisherOperationCommand(resource, action, flags, localContext)
  if (publisher !== undefined) return publisher
  const rebuild = await rebuildOperationCommand(resource, action, flags, localContext)
  if (rebuild !== undefined) return rebuild
  const backup = await backupOperationCommand(resource, action, flags, localContext)
  if (backup !== undefined) return backup
  if (resource === 'reader') {
    const recovery = await readerOperationCommand(action, flags, operationContext)
    if (recovery !== undefined) return recovery
  }
  const extra = await remoteOperationCommand(resource, action, flags, operationContext)
  if (extra !== undefined) return extra
  const local = await localOperationCommand(resource, action, flags, localContext)
  if (local !== undefined) return local
  if (resource === 'identity') {
    const identity = await identityOperationCommand(action, flags, localContext)
    if (identity !== undefined) return identity
  }
  if (resource === 'operation' && action === 'get') {
    const opts = options(['id'], ['json'])
    const id = uuid.parse(opts.id)
    const op = deliveryReplayOperation.parse(
      (await request(access, 'delivery-operations/' + id)).body,
    )
    if (
      op.operationId !== id ||
      op.appId !== deployment.appId ||
      op.statusUrl !== '/bff/v1/delivery-operations/' + id
    )
      throw new Error('READER_CONTROL_UNAVAILABLE')
    return op
  }
  if (
    resource !== 'deliveries' ||
    (action !== 'inspect' && action !== 'replay')
  )
    throw new Error('INVALID_ARGUMENTS')
  const inspect = action === 'inspect'
  const opts = inspect
    ? options(['subscription', 'delivery'], ['json'])
    : options(
        ['subscription', 'delivery', 'expected-revision', 'reason'],
        ['dry-run', 'apply', 'json', 'wait', 'no-wait'],
      )
  const sub = uuid.parse(opts.subscription),
    id = uuid.parse(opts.delivery)
  const path = 'subscriptions/' + sub + '/dlq/' + id
  if (
    !inspect &&
    ((opts.wait && opts['no-wait']) ||
      ((opts.wait || opts['no-wait']) && !opts.apply) ||
      Boolean(opts['dry-run']) === Boolean(opts.apply) ||
      Boolean(opts.apply) !== (opts['expected-revision'] !== undefined))
  )
    throw new Error('INVALID_ARGUMENTS')
  const reason = inspect
    ? undefined
    : deliveryReplayRequest.shape.reason.parse(opts.reason)
  if (!opts.apply) {
    const head = deliveryReplayPreview.parse(
      (await request(access, path + '/replay-preview')).body,
    )
    if (
      head.appId !== deployment.appId ||
      head.subscriptionId !== sub ||
      head.deliveryId !== id
    )
      throw new Error('READER_CONTROL_UNAVAILABLE')
    if (inspect) return head
    const current = actor.parse((await request(access, 'auth/session')).body)
    const command = replayCommand(
      access.origin,
      current.userId,
      sub,
      id,
      head.generation,
      reason!,
    )
    if (head.blocker) process.exitCode = 5
    return {
      commandDigest: command.commandDigest,
      actorId: current.userId,
      action: 'REPLAY_DELIVERY',
      dryRun: true,
      reason,
      expectedRevision: String(head.generation),
      ...head,
    }
  }
  const rev = z
    .string()
    .regex(/^(0|[1-9][0-9]{0,9})$/)
    .parse(opts['expected-revision'])
  const generation = replayGeneration.parse(Number(rev))
  const current = actor.parse((await request(access, 'auth/session')).body)
  if (!current.appIds.includes(deployment.appId))
    throw new Error('SCOPE_DENIED')
  const { key } = replayCommand(
    access.origin,
    current.userId,
    sub,
    id,
    generation,
    reason!,
  )
  const result = await request(
    access,
    path + '/replays',
    { reason, expectedGeneration: generation },
    { 'idempotency-key': key, 'x-csrf-token': current.csrfToken },
  )
  let op = deliveryReplayOperation.parse(result.body)
  if (
    op.appId !== deployment.appId ||
    op.statusUrl !== '/bff/v1/delivery-operations/' + op.operationId ||
    op.actorId !== current.userId ||
    op.subscriptionId !== sub ||
    op.deliveryId !== id ||
    op.previousGeneration !== generation ||
    op.reason !== reason
  )
    throw new Error('OUTCOME_UNKNOWN')
  operationId = op.operationId
  if (opts['no-wait'] && op.status === 'PENDING') {
    process.exitCode = 7
    return op
  }
  const deadline = Date.now() + 310000
  while (op.status === 'PENDING') {
    if (Date.now() >= deadline) throw new Error('OUTCOME_UNKNOWN')
    await sleep(1000)
    op = deliveryReplayOperation.parse(
      (await request(access, 'delivery-operations/' + operationId)).body,
    )
    if (
      op.operationId !== operationId ||
      op.appId !== deployment.appId ||
      op.actorId !== current.userId ||
      op.deliveryId !== id ||
      op.subscriptionId !== sub ||
      op.previousGeneration !== generation ||
      op.reason !== reason
    )
      throw new Error('OUTCOME_UNKNOWN')
  }
  if (op.status === 'FAILED') process.exitCode = 5
  return op
}
try {
  console.log(JSON.stringify(await run()))
} catch (err) {
  const code =
    err instanceof Error && safeCode.test(err.message)
      ? err.message
      : err instanceof z.ZodError ||
          (err instanceof TypeError &&
            'code' in err &&
            String(err.code).startsWith('ERR_PARSE_ARGS'))
        ? 'INVALID_ARGUMENTS'
        : flags.includes('--apply')
          ? 'OUTCOME_UNKNOWN'
          : 'OPERATION_FAILED'
  const status =
    err instanceof Failure
      ? err.status
      : ['OUTCOME_UNKNOWN', 'UNKNOWN_REQUIRES_INSPECTION'].includes(code)
        ? 7
      : [
            'INVALID_ARGUMENTS',
            'INVALID_BFF_ORIGIN',
            'SESSION_FILE_REQUIRED',
            'HTTPS_ORIGIN_REQUIRED',
            'REDACTION_REQUIRED',
            'READ_ONLY_REQUIRED',
            'INVALID_BLOCK_RANGE',
          ].includes(code)
        ? 2
        : [
              'SCOPE_DENIED',
              'INVALID_CREDENTIALS',
              'SESSION_INVALID',
              'CSRF_INVALID',
              'INVALID_SECRET_FILE',
              'UNSAFE_OPERATOR_STATE_DIRECTORY',
              'RUNTIME_CREDENTIAL_REQUIRED',
              'ORIGIN_DENIED',
            ].includes(code)
          ? 3
          : [
                'REVISION_CONFLICT',
                'REPLAY_BLOCKED',
                'REPLAY_PENDING',
                'IDEMPOTENCY_KEY_REUSED',
                'DELIVERY_NOT_FOUND',
                'OPERATION_NOT_FOUND',
                'API_KEY_NOT_FOUND',
                'RETRIEVAL_NOT_ELIGIBLE',
                'POLICY_NOT_VALIDATED',
                'ATTEMPT_NOT_RECOVERABLE',
                'REPLACEMENT_PENDING',
                'REPLACEMENT_STALE',
                'PLAN_EXPIRED',
                'PLAN_REASON_MISMATCH',
                'STALE_QUOTE',
                'FEE_CAP',
                'GAS_CAP',
                'INSUFFICIENT_BALANCE',
                'BUDGET_EXHAUSTED',
                'NONCE_RECONCILIATION_REQUIRED',
                'REPLACEMENT_CLIENT_POLICY_UNQUALIFIED',
                'SENDER_NOT_FOUND',
                'SOURCE_NOT_CONFIGURED',
                'ACTIVE_POLICY_CHANGED',
                'RECOVERY_PENDING',
                'RECOVERY_RANGE_NOT_FINALIZED',
                'READER_LANE_NOT_GAPPED',
                'RECOVERY_CONFLICT_RETAINED',
                'INDEX_COVERAGE_INCOMPLETE',
                'INDEX_SCOPE_UNAVAILABLE',
                'REBUILD_INDEX_UNAVAILABLE',
                'READER_CONTEXT_AMBIGUOUS',
                'INDEPENDENT_READER_REQUIRED',
                'IDENTITY_REPLACEMENT_REQUIRED',
                'MANIFEST_VERSION_NOT_ADVANCED',
                'PRODUCER_EPOCH_NOT_ADVANCED',
                'OFFLINE_TRANSITION_PLAN_ONLY',
              ].includes(code)
            ? 5
            : [
                'OPERATION_SCOPE_MISMATCH', 'FINALIZED_HISTORY_CONFLICT', 'RPC_CONTRADICTION',
                'FINALITY_SOURCE_MISMATCH', 'OPERATOR_PLAN_INTEGRITY_FAILED',
                'INDEX_COMPARISON_SCOPE_MISMATCH', 'INDEX_SCOPE_MISMATCH',
                'INVALID_READER_INDEX', 'UNSAFE_READER_INDEX', 'READER_INDEX_CHANGED',
                'READER_INDEX_INCOMPLETE', 'READER_INDEX_INTEGRITY_FAILED', 'READER_INDEX_ORDER_INVALID',
                'REBUILD_SCOPE_MISMATCH', 'MANIFEST_DIGEST_MISMATCH', 'SOURCE_CONFIGURATION_CHANGED',
                'DOMAIN_MISMATCH', 'EXISTING_LANE_PERMISSION_CHANGED',
              ].includes(code)
              ? 6
              : 4
  console.error(
    JSON.stringify({
      state: 'FAILED',
      code,
      operationId,
      commandDigest,
      retryable: status === 4,
    }),
  )
  process.exitCode = status
}
