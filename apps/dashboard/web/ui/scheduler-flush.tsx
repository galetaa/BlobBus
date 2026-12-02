import { commandId } from './command-id'
import { RuntimeControl } from './runtime-control'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  flushOperation,
  flushRequest,
  runtimeDetails,
} from '@blobbus/config/policy-view'
import { ApiError, call, useRead, type Session } from './api'
import { Copy, ErrorBox, Field, Loading } from './shared'

const pendingCommand = z.strictObject({
  key: z.uuid(),
  body: flushRequest,
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof pendingCommand>
const reasons: Record<string, string> = {
  BUDGET_EXHAUSTED: 'Исчерпан доступный бюджет.',
  INSUFFICIENT_BALANCE: 'На счёте отправителя недостаточно средств.',
  FEE_CAP: 'Цена превышает установленный предел.',
  GAS_CAP: 'Оценка газа превышает лимит.',
  ESTIMATE_UNAVAILABLE: 'Нет допустимой оценки газа.',
  NONCE_RECONCILIATION_REQUIRED: 'Значение pending nonce требует сверки.',
  SOURCE_UNAVAILABLE: 'Источник данных сети временно недоступен.',
  STALE_QUOTE: 'Оценка стоимости устарела.',
  STALE_PLAN: 'Состав очереди изменился во время проверки.',
  POLICY_CHANGED: 'Версия политики изменилась во время проверки.',
  DEPLOYMENT_MISMATCH: 'Проверка развёрнутого Registry выявила расхождение.',
  NO_FEASIBLE_TRANSPORT: 'Оба транспорта недоступны для этой выборки.',
  SCAN_BUDGET_EXHAUSTED:
    'Планировщик исчерпал лимит просмотра очереди для одного цикла.',
  SENDER_BUSY: 'Отправитель обрабатывает ранее назначенный nonce.',
  DISPATCH_PAUSED: 'Отправка приостановлена.',
  UNEXPECTED_NONCE_CONSUMED:
    'Отправитель остановлен до сверки неизвестного nonce.',
  FINALIZED_HISTORY_CONFLICT:
    'Обнаружено противоречие в финализированной истории.',
  RUNTIME_CHANGED: 'Параметры управления изменились после принятия команды.',
}

export function SchedulerFlush({ s }: { s: Session }) {
  const runtime = useRead(
    () => call('runtime', runtimeDetails),
    s.userId + '/' + s.authRevision,
  )
  const [reason, setReason] = useState(''),
    [command, setCommand] = useState<Command | null>(null),
    [receipt, setReceipt] = useState<z.infer<typeof flushOperation>>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const running = useRef(false),
    mounted = useRef(false)
  const storageKey = [
    'bb-scheduler-flush',
    s.userId,
    s.authRevision,
    runtime.data?.appId ?? '',
  ].join('/')
  useEffect(() => {
    mounted.current = true
    if (runtime.data) {
      try {
        const raw = sessionStorage.getItem(storageKey)
        if (raw) {
          const pending = pendingCommand.parse(JSON.parse(raw))
          if (pending.body.appId === runtime.data.appId) {
            setCommand(pending)
            setReason(pending.body.reason)
            void run(pending)
          }
        }
      } catch {
        sessionStorage.removeItem(storageKey)
      }
    }
    return () => {
      mounted.current = false
    }
  }, [storageKey])
  async function run(pending: Command) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    setReceipt(undefined)
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(pending))
      setCommand(pending)
      let op = pending.operationId
        ? await call(
            'scheduler/operations/' + pending.operationId,
            flushOperation,
          )
        : await call('scheduler/flush', flushOperation, 'POST', pending.body, {
            'x-csrf-token': s.csrfToken,
            'idempotency-key': pending.key,
          })
      if (!mounted.current) return
      const accepted = { ...pending, operationId: op.operationId }
      sessionStorage.setItem(storageKey, JSON.stringify(accepted))
      setCommand(accepted)
      setReceipt(op)
      for (let i = 0; i < 20 && op.status === 'PENDING'; i++) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(250 * (i + 1), 2000)),
        )
        if (!mounted.current) return
        op = await call(
          'scheduler/operations/' + op.operationId,
          flushOperation,
        )
        if (!mounted.current) return
        setReceipt(op)
      }
      if (op.status === 'SUCCEEDED') {
        sessionStorage.removeItem(storageKey)
        setCommand(null)
        setReason('')
        runtime.refreshMetadata()
      }
    } catch (e) {
      if (!mounted.current) return
      setError((e as Error).message)
      if (
        e instanceof ApiError &&
        ![401, 403, 429].includes(e.status) &&
        e.status < 500
      ) {
        sessionStorage.removeItem(storageKey)
        setCommand(null)
        runtime.refreshMetadata()
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const result = receipt?.status === 'SUCCEEDED' ? receipt.result : undefined
  const flushPanel = (
    <section className="panel form">
      <h2>Проверка отправки</h2>
      {!runtime.data && !runtime.error && <Loading />}
      {runtime.error && (
        <button onClick={runtime.refresh}>
          Повторить чтение параметров отправки
        </button>
      )}
      {runtime.data && (
        <p>
          Ревизия управления {runtime.data.revision}.{' '}
          {runtime.data.dispatchPaused ? 'Отправка приостановлена.' : ''}
        </p>
      )}
      <Field title="Причина проверки">
        <input
          value={reason}
          maxLength={500}
          disabled={busy || !!command}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      <button
        disabled={busy || !runtime.data || (!command && !reason.trim())}
        onClick={() => {
          if (command) void run(command)
          else if (runtime.data)
            void run({
              key: commandId(),
              body: {
                appId: runtime.data.appId,
                expectedRevision: runtime.data.revision,
                reason,
              },
            })
        }}
      >
        {command ? 'Уточнить результат проверки' : 'Проверить отправку сейчас'}
      </button>
      <ErrorBox message={error || runtime.error} />
      {receipt && (
        <dl className="facts">
          <dt>Операция</dt>
          <dd>
            <Copy value={receipt.operationId} />
          </dd>
        </dl>
      )}
      <div role="status">
        {receipt?.status === 'PENDING' &&
          'Команда принята. Ожидается решение отправителя.'}
        {result?.state === 'NO_ELIGIBLE_EVENTS' &&
          'В очереди нет событий, доступных для отправки.'}
        {result?.state === 'PREPARED' && (
          <>
            Транзакция подготовлена. Идентификатор резерва nonce{' '}
            <code>{result.familyId}</code>.
          </>
        )}
        {result?.state === 'BLOCKED' && (
          <>
            Отправка заблокирована. {reasons[result.reason] ?? result.reason}
            {result.calldata &&
              result.blob &&
              result.calldata !== result.blob && (
                <p>
                  Calldata · {reasons[result.calldata] ?? result.calldata} Blob
                  · {reasons[result.blob] ?? result.blob}
                </p>
              )}
          </>
        )}
      </div>
    </section>
  )
  return (
    <>
      {runtime.data && (
        <RuntimeControl s={s} state={runtime.data} refresh={runtime.refreshMetadata} />
      )}
      {flushPanel}
    </>
  )
}
