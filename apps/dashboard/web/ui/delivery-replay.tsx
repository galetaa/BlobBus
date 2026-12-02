import { commandId } from './command-id'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  deliveryReplayOperation,
  deliveryReplayRequest,
  deliveryFailure,
} from '@blobbus/config/reader-view'
import { ApiError, call, type Session } from './api'
import { Copy, ErrorBox, Field } from './shared'

type Row = z.infer<typeof deliveryFailure>
const target = deliveryFailure.pick({
  subscriptionId: true,
  deliveryId: true,
  eventId: true,
  laneId: true,
  sequence: true,
  appId: true,
  chainId: true,
})
const savedCommand = z.strictObject({
  target,
  key: z.uuid(),
  body: deliveryReplayRequest,
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof savedCommand>
export function DeliveryReplay({
  subscription,
  session,
  selected,
  clear,
  busyChanged,
  refresh,
}: {
  subscription: string
  session: Session
  selected: Row | undefined
  clear: () => void
  busyChanged: (v: boolean) => void
  refresh: () => void
}) {
  const storage = [
    'dlq-replay',
    session.userId,
    session.authRevision,
    subscription,
  ].join('/')
  const [saved, setSaved] = useState<Command>()
  const [operation, setOperation] =
    useState<z.infer<typeof deliveryReplayOperation>>()
  const [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false)
  const [reason, setReason] = useState(''),
    [error, setError] = useState(''),
    [retry, setRetry] = useState(0)
  const pending = useRef(false),
    refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storage)
      if (raw) {
        const previous = savedCommand.parse(JSON.parse(raw))
        if (
          previous.target.subscriptionId !== subscription ||
          !session.appIds.includes(previous.target.appId)
        )
          throw new Error()
        setSaved(previous)
      }
      setReady(true)
    } catch {
      setError('Не удалось прочитать сохранённую команду в этой вкладке.')
    }
  }, [storage, subscription, session.appIds])
  useEffect(() => busyChanged(!!saved), [saved, busyChanged])
  const operationId = saved?.operationId
  useEffect(() => {
    if (!operationId || operation?.finishedAt) return
    let active = true,
      timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const result = await call(
          'delivery-operations/' + operationId,
          deliveryReplayOperation,
        )
        if (!active) return
        if (
          result.deliveryId !== saved?.target.deliveryId ||
          result.subscriptionId !== subscription ||
          result.eventId !== saved.target.eventId
        )
          throw new Error('Квитанция относится к другой доставке.')
        setOperation(result)
        setError('')
        if (result.finishedAt) {
          refreshRef.current()
          return
        }
      } catch (e) {
        if (!active) return
        setError((e as Error).message)
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) return
      }
      timer = setTimeout(read, 2000)
    }
    void read()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [operationId, operation?.finishedAt, retry, saved, subscription])
  const row = saved?.target ?? selected
  async function send() {
    if (!row || !ready || pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    let attempted = false
    try {
      const item = saved ?? {
        key: commandId(),
        body: deliveryReplayRequest.parse({ reason }),
        target: {
          subscriptionId: row.subscriptionId,
          deliveryId: row.deliveryId,
          laneId: row.laneId,
          eventId: row.eventId,
          sequence: row.sequence,
          chainId: row.chainId,
          appId: row.appId,
        },
      }
      sessionStorage.setItem(storage, JSON.stringify(item))
      setSaved(item)
      attempted = true
      const result = await call(
        'subscriptions/' +
          row.subscriptionId +
          '/dlq/' +
          row.deliveryId +
          '/replays',
        deliveryReplayOperation,
        'POST',
        item.body,
        { 'x-csrf-token': session.csrfToken, 'idempotency-key': item.key },
      )
      if (
        result.eventId !== row.eventId ||
        result.laneId !== row.laneId ||
        result.sequence !== row.sequence
      )
        throw new Error('Результат команды требует повторной проверки.')
      const accepted = { ...item, operationId: result.operationId }
      sessionStorage.setItem(storage, JSON.stringify(accepted))
      setSaved(accepted)
      setOperation(result)
      if (result.finishedAt) refreshRef.current()
    } catch (e) {
      if (
        attempted &&
        e instanceof ApiError &&
        e.status < 500 &&
        e.status !== 429
      ) {
        sessionStorage.removeItem(storage)
        setSaved(undefined)
        clear()
        refreshRef.current()
      }
      setError((e as Error).message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  function close() {
    sessionStorage.removeItem(storage)
    setSaved(undefined)
    setOperation(undefined)
    setReason('')
    setError('')
    clear()
  }
  if (!row) return error ? <ErrorBox message={error} /> : null
  return (
    <section className="panel form" aria-label="Команда повторной доставки">
      <h2>Повтор доставки</h2>
      <p>
        Сеть {row.chainId} · Приложение <Copy value={row.appId} />
      </p>
      <p>
        Подписка <Copy value={row.subscriptionId} /> · Позиция {row.sequence}
      </p>
      <p>
        Событие <Copy value={row.eventId} />
      </p>
      <ErrorBox message={error} />
      {operationId ? (
        <>
          <p>
            Операция <Copy value={operationId} /> ·{' '}
            {operation?.status ?? 'Проверка состояния'}
          </p>
          <p>Причина запроса · {saved?.body.reason}</p>
          {operation?.result && (
            <p role="status">
              Открыто поколение {operation.result.replayGeneration}. Получатель
              может снова запросить событие.
            </p>
          )}
          {operation?.error && (
            <p role="alert">
              Команда завершилась с причиной {operation.error}.
            </p>
          )}
          {operation?.finishedAt ? (
            <button onClick={close}>Закрыть квитанцию</button>
          ) : (
            <button onClick={() => setRetry((n) => n + 1)}>
              Проверить состояние
            </button>
          )}
        </>
      ) : (
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <Field title="Причина повтора">
            <textarea
              value={saved?.body.reason ?? reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={!!saved}
              required
              maxLength={1000}
            />
          </Field>
          <button
            disabled={
              !ready ||
              busy ||
              !deliveryReplayRequest.safeParse({
                reason: saved?.body.reason ?? reason,
              }).success
            }
          >
            {saved ? 'Проверить исходную команду' : 'Подтвердить повтор'}
          </button>
          {!saved && (
            <button type="button" disabled={busy} onClick={close}>
              Отмена
            </button>
          )}
        </form>
      )}
    </section>
  )
}
