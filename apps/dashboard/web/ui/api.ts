import { commandId } from './command-id'
import { useEffect, useRef, useState } from 'react'
import { publicationStatus } from '@blobbus/config/publication'
import { z } from 'zod'
import { clearProblems, rememberProblem, safeDetails, safeReference, type SafeProblem } from './api-diagnostics'
export const grant = z.object({
  appId: z.string(),
  producer: z.string(),
  producerEpoch: z.string(),
  streamIds: z.array(z.string()),
  serviceClasses: z.array(z.number()),
})
export const user = z.object({
  id: z.string(),
  login: z.string(),
  displayName: z.string(),
  role: z.string(),
  appIds: z.array(z.string()),
  scopes: z.array(z.string()),
  jobGrants: z.array(grant),
  revision: z.string(),
  status: z.string(),
})
export const session = user
  .omit({ id: true, revision: true, status: true })
  .extend({
    userId: z.string(),
    csrfToken: z.string(),
    absoluteExpiresAt: z.string(),
    authRevision: z.number(),
  })
export type Session = z.infer<typeof session>
export const catalog = z.object({
  appId: z.string(),
  chainId: z.string(),
  registry: z.string(),
  lanes: z.array(
    z.object({
      producer: z.string(),
      producerEpoch: z.string(),
      streamId: z.string(),
      serviceClasses: z.array(z.number()),
    }),
  ),
})
export type Catalog = z.infer<typeof catalog>
export const draft = z.object({
  draftId: z.string(),
  appId: z.string(),
  jobId: z.string(),
  title: z.string(),
  executorId: z.string(),
  taskDigest: z.string(),
  requestedUnits: z.string(),
  serviceClass: z.number(),
  state: z.enum(['DRAFT', 'PUBLISHED']),
  producer: z.string(),
  producerEpoch: z.string(),
  streamId: z.string(),
  revision: z.string(),
  updatedAt: z.string(),
  publishedEventId: z.string().nullable(),
  createdBy: z.string(), updatedBy: z.string(), createdAt: z.string(), publishedAt: z.string().nullable(),
})
export type Draft = z.infer<typeof draft>
export const detail = z.object({
  draft,
  publicationStatus: publicationStatus.optional(),
  people: z.record(z.string(),z.string()).optional(),
})
export const receipt = z.object({
  draftId: z.string(),
  revision: z.string(),
  eventId: z.string().optional(),
})
export const empty = z.unknown()
const messages: Record<string, string> = {
  SERVICE_UNAVAILABLE: 'Сервис временно недоступен. Повторите запрос после восстановления соединения.',
  NETWORK_NOT_CONFIGURED: 'Этот сетевой источник ещё не настроен на сервере.',
  NETWORK_DISABLED: 'Выбранный сетевой источник отключён в этой установке.',
  NETWORK_CONFIGURATION_CHANGED: 'Настройки сетевого стенда изменились. Выполните проверку заново.',
  NETWORK_CONFIGURATION_INVALID: 'Серверная конфигурация сетевого стенда не прошла проверку.',
  NETWORK_SPEND_NOT_AUTHORIZED: 'Подтвердите разрешение на расход в пределах указанного лимита.',
  NETWORK_BUDGET_LIMIT: 'Указанный лимит превышает допустимый бюджет стенда.',
  NETWORK_BUDGET_INSUFFICIENT: 'Доступного бюджета недостаточно для выбранной нагрузки.',
  NETWORK_BUDGET_NOT_ENFORCEABLE: 'Проверка не подтвердила, что отправитель ограничен выбранным бюджетом.',
  NETWORK_ENVIRONMENT_BUSY: 'На этом сетевом стенде уже выполняется прогон. Дождитесь его завершения.',
  NETWORK_RUNTIME_BLOCKED: 'Отправитель пока не готов к прогону. Проверьте его состояние и незавершённые попытки.',
  NETWORK_WORKLOAD_ALREADY_USED: 'Эта подписанная нагрузка уже использована. Выберите новую нагрузку для отдельного прогона.',
  NETWORK_PREFLIGHT_TIMEOUT: 'Сетевой стенд не завершил проверку за 90 секунд. Проверьте доступность узлов и повторите проверку.',
  NETWORK_START_TIMEOUT: 'Сервер не завершил подтверждение запуска за 90 секунд. Повторите исходную команду с прежним ключом и проверьте список прогонов: запуск уже мог сохраниться.',
  NETWORK_SOURCE_UNAVAILABLE: 'Узлы выбранной сети временно недоступны.',
  NETWORK_MAINNET_FORBIDDEN: 'Этот исполнитель предназначен для локального стенда и тестовых сетей.',
  NETWORK_POLICY_MISMATCH: 'Активная политика отличается от закреплённой в конфигурации прогона.',
  NETWORK_RUN_NOT_FOUND: 'Сетевой прогон недоступен в текущем контексте.',
  NETWORK_STORAGE_UNAVAILABLE: 'Хранилище сетевых прогонов временно недоступно.',
  INVALID_RESEARCH_COMBINATION: 'Выбранный эксперимент несовместим с этим профилем нагрузки или набором политик.',
  RESEARCH_CATALOG_UNAVAILABLE: 'Каталог исследовательских экспериментов недоступен. Проверьте установку runner.',
  RESEARCH_BUDGET_LIMIT: 'Лимит превышает допустимое значение исследовательского прогона.',
  RESEARCH_PREFLIGHT_BUSY: 'Предыдущая проверка ещё выполняется. Дождитесь её результата.',
  STALE_RESEARCH_PREFLIGHT: 'Проверка устарела или её параметры изменились. Выполните её заново.',
  RESEARCH_RUN_BUSY: 'Исследовательский прогон уже выполняется. Дождитесь результата или остановите свой прогон.',
  RESEARCH_RATE_LIMITED: 'Слишком много исследовательских команд. Повторите через минуту.',
  RESEARCH_STORAGE_UNAVAILABLE: 'Хранилище исследовательских прогонов недоступно или на диске недостаточно места.',
  RESEARCH_REPORT_NOT_READY: 'Результат ещё не подготовлен. Дождитесь завершения прогона и проверки.',
  RESEARCH_RESULT_PIN_MISMATCH: 'Результат не совпал с закреплённым SHA-256. Обновите сведения о прогоне.',
  RESEARCH_RUN_NOT_FOUND: 'Исследовательский прогон недоступен в текущем контексте.',
  RESEARCH_PREFLIGHT_NOT_FOUND: 'Предварительная проверка недоступна в текущем контексте.',
  RESEARCH_ITEM_NOT_FOUND: 'Этот исследовательский материал недоступен текущему пользователю.',
  POLICY_SERVICE_UNAVAILABLE: 'Сведения о политике publisher сейчас недоступны.',
  BATCH_INDEX_INCONSISTENT: 'Состав сохранённого пакета расходится с индексом событий.',
  BATCH_NOT_FOUND: 'Пакет недоступен в этом приложении.',
  ATTEMPT_NOT_FOUND: 'Попытка отправки недоступна.',
  ATTEMPT_NOT_RECOVERABLE: 'Состояние попытки изменилось. Обновите сведения об отправке.',
  RECONCILE_PENDING: 'Сверка этого семейства уже принята. Дождитесь результата и обновите сведения.',
  POLICY_IMMUTABLE: 'Эта версия зафиксирована. Создайте новый черновик для изменений.',
  SENDER_POLICY_UNAVAILABLE: 'Для приложения ещё не настроен счёт отправителя.',
  POLICY_INVALID: 'Параметры политики не соответствуют установке.',
  POLICY_NOT_FOUND: 'Версия политики недоступна.',
  READER_PUBLICATION_NOT_FOUND: 'Публикация недоступна в этом приложении.',
  READER_PUBLICATION_MISMATCH: 'Reader вернул несогласованные сведения о публикации.',
  READER_CONTENT_NOT_FOUND: 'Reader не нашёл выбранное свидетельство.',
  READER_CONTENT_MISMATCH: 'Проверка целостности содержимого не прошла.',
  READER_EVENT_MISMATCH: 'Проверка целостности сведений о событии не прошла.',
  STALE_DRY_RUN:
    'Параметры или версия проверки изменились. Проверьте прогон снова.',
  DRY_RUN_INFEASIBLE:
    'Проверка выявила недоступный транспорт или недостаточный бюджет.',
  BENCHMARK_ALREADY_FINISHED: 'Прогон уже завершился.',
  BENCHMARK_STORAGE_UNAVAILABLE:
    'Каталог прогона недоступен или на диске недостаточно места.',
  BENCHMARK_REVIEW_FAILED:
    'Сервер не смог проверить симуляцию. Повторите проверку после восстановления runner.',
  BENCHMARK_REVIEW_INVALID: 'Сохранённая проверка не прошла сверку SHA-256.',
  INVALID_BENCHMARK_PROFILE:
    'Проверьте seed, профиль нагрузки и лимит бюджета. Для сетки обучения нужен обучающий seed.',
  BENCHMARK_PROFILES_UNAVAILABLE:
    'Каталог профилей недоступен. Проверьте установку benchmark-runner.',
  BENCHMARK_REPORT_INVALID:
    'Содержимое отчёта не прошло проверку. Обратитесь к владельцу установки.',
  BENCHMARK_REFERENCE_UNAVAILABLE:
    'Контрольная серия недоступна. Проверьте файлы поставки и повторите импорт.',
  BENCHMARK_NOT_FOUND: 'Прогон или отчёт недоступен в текущем стенде.',
  CLOUD_DISABLED: 'Облачные функции отключены в этой установке.',
  CLOUD_UNAVAILABLE:
    'Связь с облачной базой прервана. Сохранение не подтверждено.',
  CLOUD_SCHEMA_INCOMPATIBLE:
    'Версия схемы общей базы несовместима с приложением. Владелец установки должен проверить миграции; локальные задания доступны.',
  INVALID_RESPONSE: 'Сервис вернул несовместимый ответ. Обновите данные или передайте диагностику владельцу установки.',
  WORKSPACE_NOT_FOUND: 'Рабочее пространство недоступно.',
  PROFILE_NOT_FOUND: 'Профиль ещё не создан в рабочем пространстве.',
  CHECKPOINT_NOT_FOUND:
    'Reader ещё не обнаружил эту контрольную точку в доступном контексте.',
  INVALID_EXPIRY:
    'Проверьте срок действия ключа. Для рабочего профиля укажите дату в пределах 90 суток.',
  KEY_NOT_FOUND: 'Ключ недоступен в текущем приложении.',
  READER_LANE_NOT_FOUND: 'Lane недоступна в текущем контексте reader.',
  READER_EVENT_NOT_FOUND:
    'Reader ещё не обнаружил это событие в доступном контексте.',
  CURSOR_CONTEXT_MISMATCH: 'Эта страница относится к другому снимку или пользователю.',
  SNAPSHOT_BUILD_BUSY: 'Reader не успел подготовить снимок. Повторите запрос.',
  FILTER_TOO_BROAD: 'Более 100 000 записей. Сузьте фильтр и повторите запрос.',
  RESUME_PENDING: 'Предыдущая команда возобновления ожидает проверки.',
  SENDER_NOT_CONFIGURED: 'Установке требуется настроенный отправитель.',
  SENDER_CONFIGURATION_MISMATCH: 'Конфигурация счёта расходится с установкой.',
  RECONCILE_REQUIRED: 'Отправитель ожидает обязательной сверки.',
  UNEXPECTED_NONCE_CONSUMED: 'Требуется расследование занятого nonce.',
  FINALIZED_HISTORY_CONFLICT:
    'Обнаружено расхождение финализированной истории.',
  DEPLOYMENT_MISMATCH: 'Параметры сети расходятся с манифестом.',
  FLUSH_PENDING: 'Предыдущая проверка отправки ещё выполняется.',
  SNAPSHOT_LIMIT: 'Достигнут лимит активных снимков. Повторите после окончания их срока.',
  SOURCE_NOT_CONFIGURED: 'Выбранный источник недоступен в конфигурации reader.',
  REPLAY_BLOCKED: 'Доставка пока недоступна для повтора. Обновите данные подписки и потока.',
  REPLAY_PENDING: 'Для этой доставки уже принята команда повтора.',
  DELIVERY_NOT_FOUND: 'Доставка недоступна в этой подписке.',
  RETRIEVAL_NOT_ELIGIBLE: 'Данные публикации уже доступны или публикация выбыла из канонической цепочки.',
  READER_HALTED: 'Reader остановлен для проверки сети.',
  RETRIEVAL_RETRY_PENDING: 'Для этой публикации уже выполняется команда. Обновите сведения.',
  READER_CONTROL_UNAVAILABLE: 'Сервис команд reader временно недоступен.',
  CONSUMER_UNAVAILABLE: 'Квитанция получателя временно недоступна.',
  READER_UNAVAILABLE: 'Источник данных reader временно недоступен.',
  INVALID_CREDENTIALS: 'Проверьте логин и пароль.',
  SESSION_INVALID: 'Срок действия сессии истёк. Войдите снова.',
  LOGIN_RATE_LIMITED: 'Слишком много попыток входа. Повторите через минуту.',
  SCOPE_DENIED: 'Для этого действия нужны дополнительные права.',
  JOB_GRANT_DENIED: 'Выбранный поток или класс недоступен для публикации.',
  CLOUD_RATE_LIMITED:
    'Достигнут лимит записей в пространство. Повторите через минуту.',
  CLOUD_QUOTA_EXCEEDED: 'Достигнут предел записей в пространстве.',
  FILTER_VERSION_UNSUPPORTED: 'Эта версия фильтра доступна только для чтения.',
  INVALID_DRAFT: 'Проверьте поля задания.',
  JOB_ID_EXISTS: 'Задание с таким Job ID уже существует.',
  REVISION_CONFLICT:
    'Другой пользователь изменил запись. Введённые поля сохранены. Откройте актуальную версию перед повтором.',
  OUTCOME_UNKNOWN:
    'Ответ потерян. Повторите исходную команду, чтобы узнать результат.',
  SNAPSHOT_QUOTA_EXCEEDED:
    'Открыты четыре снимка списка. Следующий станет доступен в течение пяти минут.',
  CURSOR_EXPIRED: 'Срок снимка истёк. Обновите список.',
  LAST_OWNER_REQUIRED: 'Должен остаться хотя бы один активный владелец.',
  LOGIN_EXISTS: 'Этот логин уже занят.',
  DRAFT_NOT_FOUND: 'Черновик недоступен или удалён.',
  INVALID_REQUEST: 'Проверьте введённые значения.',
  LOCAL_PRODUCER_UNAVAILABLE: 'Сервис заданий временно недоступен.',
}
export class ApiError extends Error {
  readonly problem: SafeProblem
  constructor(
    readonly code: string,
    readonly status: number,
    diagnostic: Partial<Omit<SafeProblem, 'code' | 'status' | 'summary' | 'occurredAt'>> = {},
  ) {
    const summary = code === 'CLOUD_UNAVAILABLE' && diagnostic.method === 'GET'
      ? 'Не удалось получить актуальные данные из общей базы.'
      : messages[code] ?? 'Не удалось выполнить запрос (' + code + ').'
    const requestId = safeReference(diagnostic.requestId)
    super(summary + (requestId ? '\nЗапрос: ' + requestId : ''))
    this.problem = {
      code, status, summary, occurredAt: new Date().toISOString(),
      retryable: diagnostic.retryable ?? (status === 429 || status >= 500),
      method: diagnostic.method ?? 'GET', route: diagnostic.route ?? '',
      details: safeDetails(diagnostic.details),
      ...(requestId ? { requestId } : {}),
      ...(safeReference(diagnostic.operationId) ? { operationId: diagnostic.operationId } : {}),
      ...(diagnostic.retryAfterSeconds !== undefined ? { retryAfterSeconds: diagnostic.retryAfterSeconds } : {}),
    }
    rememberProblem(this.message, this.problem)
  }
}
export async function call<T>(
  path: string,
  schema: z.ZodType<T>,
  method = 'GET',
  data?: unknown,
  headers?: Record<string, string>,
) {
  let response: Response, body: unknown
  const location = { method, route: '/bff/v1/' + path.split('?')[0] }
  try {
    response = await fetch('/bff/v1/' + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(
        path === 'benchmark-network/preflight' || (method === 'POST' && path === 'benchmark-network/runs')
          ? 100000
          : /^(?:workspaces(?:[/?]|$)|cloud-)/.test(path) ? 10000 : 15000,
      ),
      headers: {
        ...(data === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    })
    body = response.status === 204 ? null : await response.json()
  } catch {
    throw new ApiError(
      method === 'GET' ? 'SERVICE_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
      503,
      location,
    )
  }
  if (!response.ok) {
    const error = z
      .object({ error: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/), requestId: z.string().optional(),
        operationId: z.string().optional(), retryable: z.boolean().optional(), details: z.unknown().optional() }) })
      .safeParse(body)
    if (error.data?.error.code === 'SESSION_INVALID' && path !== 'auth/session') {
      clearProblems()
      window.dispatchEvent(new Event('bb-session-expired'))
    }
    const retry = response.headers.get('retry-after')
    const retryAfterSeconds = retry && /^[0-9]{1,6}$/.test(retry) ? Number(retry) : undefined
    throw new ApiError(
      error.data?.error.code ?? 'SERVICE_UNAVAILABLE',
      response.status,
      { ...location, ...error.data?.error,
        details: safeDetails(error.data?.error.details),
        requestId: error.data?.error.requestId ?? response.headers.get('x-request-id') ?? undefined,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      },
    )
  }
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new ApiError('INVALID_RESPONSE', 503, {
    ...location, requestId: response.headers.get('x-request-id') ?? undefined,
  })
  if (path === 'auth/logout') clearProblems()
  return parsed.data
}
export function useRead<T>(load: () => Promise<T>, identity: string) {
  const [state, set] = useState<{ id: string; data?: T; error?: string; lastSuccessAt?: string; stale?: boolean }>({
      id: '',
    }),
    [tick, refresh] = useState(0)
  const quiet = useRef(false)
  const pending = useRef(false)
  const latest = useRef(load)
  latest.current = load
  useEffect(() => {
    let active = true
    const id = identity
    const background = quiet.current
    pending.current = true
    if (!background) set({ id })
    quiet.current = false
    latest.current().then(
      (data) => {
        if (active) set({ id, data, lastSuccessAt: new Date().toISOString(), stale: false })
      },
      (e) => {
        if (!active) return
        const transient = e instanceof ApiError && (e.status >= 500 || e.status === 429)
        set(previous => background && transient && previous.id === id
          ? { ...previous, error: e.message, stale: true }
          : { id, error: e instanceof Error ? e.message : 'Ошибка чтения', stale: true })
      },
    ).finally(() => { if (active) pending.current = false })
    return () => {
      active = false
    }
  }, [identity, tick])
  return {
    ...(state.id === identity ? state : {}),
    refresh: () => {
      quiet.current = false
      refresh((v) => v + 1)
    },
    refreshMetadata: () => {
      if (pending.current) return
      quiet.current = true
      refresh((v) => v + 1)
    },
  }
}
export function useWrite(csrf: string) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [uncertain, setUncertain] = useState(false),
    [code, setCode] = useState('')
  const pending = useRef<{ key: string; signature: string } | null>(null),
    running = useRef(false)
  async function run<T>(
    path: string,
    schema: z.ZodType<T>,
    method: string,
    body: unknown,
    done: (v: T) => void,
    headers: Record<string, string> = {},
  ) {
    if (running.current) return
    const signature = JSON.stringify([path, method, body, headers])
    if (pending.current && pending.current.signature !== signature) {
      setError('Повторите прежние значения для проверки результата сохранения.')
      return
    }
    pending.current ??= { key: commandId(), signature }
    setError('')
    setCode('')
    setBusy(true)
    running.current = true
    try {
      const v = await call(path, schema, method, body, {
        'x-csrf-token': csrf,
        'idempotency-key': pending.current.key,
        ...headers,
      })
      pending.current = null
      setUncertain(false)
      done(v)
    } catch (e) {
      setCode(e instanceof ApiError ? e.code : 'INVALID_RESPONSE')
      // A server or gateway failure may be returned after the command commits.
      // Preserve its key and exact input until a retry resolves the outcome.
      const unknown = e instanceof ApiError && e.status >= 500
      if (!unknown) pending.current = null
      setUncertain(unknown)
      setError(e instanceof Error ? e.message : 'Ошибка запроса')
    } finally {
      running.current = false
      setBusy(false)
    }
  }
  return { run, busy, error, uncertain, code }
}
export function short(s: string) {
  return s.length > 24 ? s.slice(0, 9) + '…' + s.slice(-7) : s
}
export const date = (s: string) =>
  new Intl.DateTimeFormat('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(s))
export const roles: Record<string, string> = {
  owner: 'Владелец',
  operator: 'Оператор',
  viewer: 'Наблюдатель',
  benchmark_runner: 'Исследователь',
}
