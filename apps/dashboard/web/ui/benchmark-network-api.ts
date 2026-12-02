import { z } from 'zod'
import type {
  NetworkCapability,
  NetworkPreflight,
  NetworkRunView,
  NetworkSelection,
  NetworkStart,
} from '../../src/benchmark-network-config'

const decimal = z.string().max(78).regex(/^(0|[1-9][0-9]*)$/)
const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const address = z.string().regex(/^0x[a-f0-9]{40}$/)
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const id = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/)
const source = z.enum(['LOCAL_EL_CL', 'TESTNET'])
const requestId = z.string()
const transport = z.enum(['BLOB', 'CALLDATA'])

export const networkSelection = z.strictObject({
  configId: id,
  workloadId: id,
  source,
  preset: z.literal('blobbus_v1'),
  budgetLimitWei: decimal,
  allowSpend: z.boolean(),
}) satisfies z.ZodType<NetworkSelection>

export const networkStart = z.strictObject({
  selection: networkSelection,
  reviewId: z.uuid(),
  reviewSha256: fingerprint,
  reason: z.string().trim().min(1).max(500),
}) satisfies z.ZodType<NetworkStart>

const capability = z.object({
  configId: id.nullable(),
  label: z.string(),
  source,
  state: z.enum(['CONFIGURED', 'DISABLED']),
  reasonCodes: z.array(z.string()),
  presets: z.tuple([z.literal('blobbus_v1')]),
  maxBudgetWei: decimal.nullable(),
  allowSpend: z.boolean(),
  workloads: z.array(z.object({ workloadId: id, label: z.string(), sha256: fingerprint })),
}) satisfies z.ZodType<NetworkCapability>

export const networkCapabilities = z.object({ items: z.array(capability), requestId })

export const networkPreflight = z.object({
  reviewId: z.uuid(),
  reviewSha256: fingerprint,
  selection: networkSelection,
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  startAllowed: z.boolean(),
  reasonCodes: z.array(z.string()),
  workloadSha256: fingerprint.nullable(),
  expectedEvents: count,
  durationMs: count.nullable(),
  warmupMs: count.nullable(),
  seed: decimal.nullable(),
  policyDigest: fingerprint.nullable(),
  chainId: decimal.nullable(),
  registry: address.nullable(),
  genesisHash: hash.nullable(),
  activeFork: z.literal('electra').nullable(),
  upperEstimateWei: decimal.nullable(),
  enforceableCeilingWei: decimal.nullable(),
  possibleTransports: z.array(transport),
  provenance: z.literal('LIVE_PREFLIGHT_NO_PUBLICATION'),
  requestId,
}) satisfies z.ZodType<NetworkPreflight & { requestId: string }>

const progress = z.object({
  planned: count,
  offered: count,
  accepted: count,
  rejected: count,
  unknownAdmissions: count,
  included: count,
  finalized: count,
  verifiedAvailable: count,
  censored: count,
  applied: z.null(),
  finalizedWei: decimal,
  provisionalWei: decimal,
  upperReservedWei: decimal,
  paidRevertedTransactions: count,
  paidTransactions: count,
  elapsedMs: count,
})

const receipt = z.object({
  transactionHash: hash,
  blockHash: hash,
  blockNumber: decimal,
  success: z.boolean(),
  transport,
  gasUsed: decimal,
  effectiveGasPrice: decimal,
  blobGasUsed: decimal,
  blobGasPrice: decimal,
  actualWei: decimal,
  state: z.enum(['PROVISIONAL', 'FINALIZED', 'ORPHANED']),
})

const run = z.object({
  kind: z.literal('NETWORK_EXECUTION'),
  runId: z.uuid(),
  actorId: z.string(),
  appId: hash,
  source,
  environment: z.enum(['DEVNET', 'TESTNET']),
  provenance: z.literal('OBSERVED_NETWORK'),
  selection: networkSelection,
  workloadSha256: fingerprint,
  releaseCommit: z.string().regex(/^[a-f0-9]{40}$/),
  policyDigest: fingerprint,
  manifestDigest: fingerprint,
  chainId: decimal,
  registry: address,
  genesisHash: hash,
  activeFork: z.literal('electra'),
  seed: decimal,
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  lifecycle: z.enum(['PREPARING', 'RUNNING', 'STOPPING', 'COMPLETED', 'STOPPED', 'FAILED']),
  completeness: z.enum(['COMPLETE', 'CENSORED', 'UNRESOLVED']),
  phase: z.enum(['ADMITTING', 'RECONCILING', 'FINISHED']),
  needsResume: z.boolean(),
  errorCode: z.string().nullable(),
  progress,
  receipts: z.array(receipt),
  limitations: z.array(z.string()),
  resultSha256: fingerprint.nullable(),
}) satisfies z.ZodType<NetworkRunView>

export const networkRun = run.extend({ requestId })
export const networkRuns = z.object({ items: z.array(run), requestId })
export const networkStop = z.strictObject({ reason: z.string().trim().min(1).max(500) })
export const networkResume = z.strictObject({})

export type NetworkSource = NetworkSelection['source']
export type NetworkReview = z.infer<typeof networkPreflight>
export type NetworkRun = z.infer<typeof networkRun>
export type { NetworkCapability, NetworkSelection, NetworkStart }

export function freshNetworkReview(selection: NetworkSelection, review: NetworkPreflight | null, now: number) {
  return !!review && review.startAllowed && Date.parse(review.expiresAt) > now &&
    (['configId', 'workloadId', 'source', 'preset', 'budgetLimitWei', 'allowSpend'] as const)
      .every((key) => selection[key] === review.selection[key])
}

const reasons: Record<string, string> = {
  NETWORK_NOT_CONFIGURED: 'Для этого источника ещё не настроен сетевой стенд.',
  NETWORK_DISABLED: 'Этот сетевой стенд отключён владельцем установки.',
  NETWORK_CONFIGURATION_INVALID: 'Конфигурация сетевого стенда не прошла проверку.',
  NETWORK_CONFIGURATION_CHANGED: 'Настройки стенда изменились. Требуется новая проверка.',
  NETWORK_SPEND_DISABLED: 'В конфигурации стенда не разрешены платные транзакции.',
  NETWORK_SPEND_NOT_ALLOWED: 'Для этого запуска требуется разрешение расходовать средства testnet.',
  NETWORK_SPEND_NOT_AUTHORIZED: 'Использование средств выделенного отправителя должно быть разрешено в конфигурации и подтверждено для запуска.',
  NETWORK_BUDGET_NOT_ENFORCEABLE: 'Publisher пока не обеспечивает выбранный верхний предел расходов.',
  NETWORK_BUDGET_MISMATCH: 'Бюджет выбранного прогона не совпадает с ограничениями publisher.',
  NETWORK_BUDGET_EXCEEDED: 'Запрошенный бюджет превышает разрешённый предел стенда.',
  NETWORK_BUDGET_LIMIT: 'Укажите положительный бюджет в пределах, разрешённых для стенда.',
  NETWORK_BUDGET_INSUFFICIENT: 'Доступный остаток бюджета меньше оценки расхода.',
  NETWORK_BUDGET_BOUND_BREACHED: 'Сверка обнаружила нарушение закреплённого предела расходов.',
  NETWORK_ENVIRONMENT_BUSY: 'На выделенном стенде есть очередь, резерв или отправки. Дождитесь их завершения.',
  NETWORK_DOMAIN_MISMATCH: 'Цепочка или registry расходятся с утверждённым манифестом.',
  NETWORK_FINALITY_MISMATCH: 'Источники расходятся в наблюдаемой финальности.',
  NETWORK_FINALIZED_HISTORY_CONFLICT: 'Обнаружено расхождение финализированной истории.',
  NETWORK_HEAD_CHANGED: 'Голова сети изменилась во время проверки. Выполните проверку снова.',
  NETWORK_MAINNET_FORBIDDEN: 'Сетевые исследования доступны только для локальной сети и testnet.',
  NETWORK_OBSERVATION_LIMIT: 'Достигнут предел наблюдения; часть исходов остаётся незавершённой.',
  NETWORK_POLICY_MISMATCH: 'Действующая политика publisher расходится с закреплённой политикой B7.',
  NETWORK_READER_UNAVAILABLE: 'Независимый reader сейчас недоступен.',
  NETWORK_RPC_CONTRADICTION: 'Наблюдения RPC расходятся. Требуется сверка сети.',
  NETWORK_RUNTIME_BLOCKED: 'Publisher пока не готов принять этот сетевой прогон.',
  NETWORK_SOURCE_UNAVAILABLE: 'Источник EL/CL временно недоступен.',
  NETWORK_TRANSPORT_INFEASIBLE: 'Для входного набора нет допустимого транспорта в текущих пределах.',
  NETWORK_UNSUPPORTED_FORK: 'Стенд не подтвердил требуемую конфигурацию Prague/Electra.',
  NETWORK_WORKLOAD_INVALID: 'Подписанный вход не прошёл проверку целостности или параметров.',
  NETWORK_WORKLOAD_NOT_FOUND: 'Выбранный набор входных событий больше не доступен в конфигурации.',
  NETWORK_WORKLOAD_CHANGED: 'Контрольная сумма входного набора изменилась.',
  NETWORK_WORKLOAD_ALREADY_USED: 'Этот подписанный вход уже использован в выбранной сети. Нужен другой набор.',
  NETWORK_PAYER_CONTAMINATED: 'У выделенного отправителя обнаружены транзакции вне этого прогона.',
  NETWORK_RUNNER_CLOSING: 'Сервис завершает работу. Повторите чтение после восстановления.',
}

export function networkReason(code: string) {
  return reasons[code] ?? 'Требуется проверка настройки стенда (' + code + ').'
}
