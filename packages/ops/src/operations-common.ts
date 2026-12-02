import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { canonical } from './operations-canonical.ts'

export const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
export const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
export const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
export const revision = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
export const actor = z.object({
  userId: z.uuid(), csrfToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  appIds: z.array(hash), role: z.enum(['owner', 'operator', 'viewer', 'benchmark_runner']),
  scopes: z.array(z.string()),
})
export type Operator = z.infer<typeof actor>
export interface OperationsContext {
  appId: string
  origin: string
  profile: string
  request(path: string, body?: unknown, headers?: Record<string, string>): Promise<unknown>
  current(): Promise<Operator>
  operation(id: string): void
  command(digest: string): void
}

export function options(flags: string[], strings: string[], booleans: string[] = []): Record<string, string | boolean | undefined> {
  const spec: Record<string, { type: 'string' | 'boolean' }> = { json: { type: 'boolean' } }
  for (const name of strings) spec[name] = { type: 'string' }
  for (const name of booleans) spec[name] = { type: 'boolean' }
  const { values, tokens } = parseArgs({ args: flags, options: spec, tokens: true, allowPositionals: false })
  if (Object.keys(values).length !== tokens.length) throw new Error('INVALID_ARGUMENTS')
  return values
}
export interface MutationOptions extends Record<string, string | boolean | undefined> {
  reason: string
  apply: boolean
  expectedRevision: string | undefined
}
export function mutationOptions(flags: string[], strings: string[] = [], allowEmptyReason = false, expected: z.ZodType<string> = revision): MutationOptions {
  const values = options(flags, [...strings, 'reason', 'expected-revision'], ['dry-run', 'apply', 'wait', 'no-wait'])
  if (Boolean(values['dry-run']) === Boolean(values.apply) ||
      Boolean(values.apply) !== (values['expected-revision'] !== undefined) ||
      (values.wait && values['no-wait']) || ((values.wait || values['no-wait']) && !values.apply))
    throw new Error('INVALID_ARGUMENTS')
  const reason = z.string().trim().min(1).max(500).refine(v => !v.includes('\0')).parse(
    values.reason ?? (allowEmptyReason && values['dry-run'] ? 'Read-only plan' : undefined),
  )
  return { ...values, reason, apply: Boolean(values.apply), expectedRevision: values.apply ? expected.parse(values['expected-revision']) : undefined }
}

export function commandIdentity(context: OperationsContext, user: Operator, action: string, target: string, body: unknown) {
  const bytes = createHash('sha256').update(canonical([
    'BB-1/operator-command', context.origin, user.userId, context.appId, action, target, body,
  ])).digest()
  const commandDigest = bytes.toString('hex')
  bytes[6] = (bytes[6]! & 0x0f) | 0x80
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex').slice(0, 32)
  return { commandDigest, key: [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-') }
}
export function scoped<T extends { appId: string }>(context: OperationsContext, value: T): T {
  if (value.appId !== context.appId) throw new Error('OPERATION_SCOPE_MISMATCH')
  return value
}
export async function currentActor(context: OperationsContext) {
  const current = await context.current()
  if (!current.appIds.includes(context.appId)) throw new Error('SCOPE_DENIED')
  return current
}
export async function preview(context: OperationsContext, action: string, target: string, body: unknown, details: unknown, blocker: string | null = null) {
  const user = await currentActor(context)
  const command = commandIdentity(context, user, action, target, body)
  if (blocker) process.exitCode = 5
  return { ...command, actorId: user.userId, appId: context.appId, action, target, dryRun: true, body, blocker, details }
}

type Receipt = { operationId: string; status: string; statusUrl: string }
export async function mutate<T extends Receipt>(
  context: OperationsContext, action: string, target: string, route: string,
  body: unknown, opts: MutationOptions, schema: z.ZodType<T>,
  validate: (operation: T, user: Operator) => boolean,
) {
  const user = await currentActor(context)
  const command = commandIdentity(context, user, action, target, body)
  context.command(command.commandDigest)
  const check = (value: unknown): T => {
    const decoded = schema.safeParse(value)
    if (!decoded.success) throw new Error('OUTCOME_UNKNOWN')
    const operation = decoded.data
    if (!validate(operation, user) || !operation.statusUrl.startsWith('/bff/v1/')) throw new Error('OUTCOME_UNKNOWN')
    return operation
  }
  let operation = check(await context.request(route, body, { 'idempotency-key': command.key, 'x-csrf-token': user.csrfToken }))
  const id = operation.operationId, statusUrl = operation.statusUrl
  context.operation(id)
  const pending = () => ['PENDING', 'RUNNING'].includes(operation.status)
  if (pending() && opts['no-wait']) { process.exitCode = 7; return { ...operation, commandDigest: command.commandDigest } }
  const deadline = Date.now() + 310000
  while (pending()) {
    if (Date.now() >= deadline) throw new Error('OUTCOME_UNKNOWN')
    await delay(1000)
    operation = check(await context.request(statusUrl.slice('/bff/v1/'.length)))
    if (operation.operationId !== id || operation.statusUrl !== statusUrl) throw new Error('OUTCOME_UNKNOWN')
  }
  if (operation.status === 'FAILED') process.exitCode = 5
  return { ...operation, commandDigest: command.commandDigest }
}
export async function artifact(value: unknown, output: string | boolean | undefined) {
  if (output === undefined) return value
  const path = z.string().min(1).max(4096).parse(output)
  const bytes = JSON.stringify(value, null, 2) + '\n'
  const file = await open(path, 'wx', 0o600)
  try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
  return { state: 'EXPORTED', path, bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex') }
}
