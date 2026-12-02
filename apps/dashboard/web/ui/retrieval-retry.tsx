import { commandId } from './command-id'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  readerPublication,
  retrievalRetryOperation,
  retrievalRetryRequest,
  retrievalSource,
} from '@blobbus/config/reader-view'
import { ApiError, call, type Session } from './api'
import { ErrorBox } from './shared'

const command = z.strictObject({
  key: z.uuid(),
  body: retrievalRetryRequest,
  operationId: z.uuid().optional(),
})
type Command = z.infer<typeof command>
type Operation = z.infer<typeof retrievalRetryOperation>

export function RetrievalRetry({
  publication: p,
  session,
  refresh,
}: {
  publication: z.infer<typeof readerPublication>
  session: Session
  refresh: () => void
}) {
  const storage = [
    'reader-retry',
    session.userId,
    session.authRevision,
    p.appId,
    p.publicationId,
  ].join('/')
  const [saved, setSaved] = useState<Command>()
  const [ready, setReady] = useState(false)
  const [operation, setOperation] = useState<Operation>()
  const [reason, setReason] = useState('')
  const [source, setSource] = useState('')
  const [review, setReview] = useState(false)
  const [hiddenOperation, setHiddenOperation] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const inflight = useRef(false)
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const write = ['owner', 'operator'].includes(session.role)
  const inspect = session.scopes.includes('operations:read')
  const operationId =
    saved?.operationId ??
    (saved || (!write && !inspect) || hiddenOperation === p.lastOperationId
      ? undefined
      : p.lastOperationId)
  const op = operation?.operationId === operationId ? operation : undefined
  const finished = Boolean(op?.finishedAt)
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storage)
      if (raw) {
        const recovered = command.parse(JSON.parse(raw))
        setSaved(recovered)
        setReason(recovered.body.reason)
        setSource(recovered.body.source ?? '')
      }
      setReady(true)
    } catch {
      setError('Не удалось прочитать сохранённую команду в этой вкладке.')
    }
  }, [storage])
  useEffect(() => {
    if (!ready || !operationId || finished) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const result = await call(
          'retrieval-operations/' + operationId,
          retrievalRetryOperation,
        )
        if (!active) return
        setOperation(result)
        setError('')
        if (result.finishedAt) {
          refreshRef.current()
          return
        }
      } catch (e) {
        if (!active) return
        if (e instanceof ApiError && e.status === 404 && !saved?.operationId) {
          setHiddenOperation(operationId)
          return
        }
        setError(
          e instanceof Error
            ? e.message
            : 'Не удалось проверить состояние операции.',
        )
        if (e instanceof ApiError && e.status < 500 && e.status !== 429) return
      }
      timer = setTimeout(poll, 2500)
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [ready, operationId, finished, tick, saved?.operationId])
  async function send() {
    if (inflight.current || !ready) return
    inflight.current = true
    setBusy(true)
    setError('')
    try {
      const item =
        saved && !saved.operationId
          ? saved
          : {
              key: commandId(),
              body: retrievalRetryRequest.parse({
                reason,
                ...(source ? { source: retrievalSource.parse(source) } : {}),
              }),
            }
      sessionStorage.setItem(storage, JSON.stringify(item))
      setSaved(item)
      const result = await call(
        'publications/' + p.publicationId + '/retrieval-retries',
        retrievalRetryOperation,
        'POST',
        item.body,
        { 'x-csrf-token': session.csrfToken, 'idempotency-key': item.key },
      )
      const accepted = { ...item, operationId: result.operationId }
      sessionStorage.setItem(storage, JSON.stringify(accepted))
      setSaved(accepted)
      setOperation(result)
      setReview(false)
      setReason('')
      setSource('')
      refreshRef.current()
    } catch (e) {
      if (e instanceof ApiError && e.status < 500 && e.status !== 429) {
        sessionStorage.removeItem(storage)
        setSaved(undefined)
        setReview(false)
        refreshRef.current()
      }
      setError(
        e instanceof Error
          ? e.message
          : 'Не удалось сохранить команду в этой вкладке.',
      )
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }
  const uncertain = Boolean(saved && !saved.operationId)
  const eligible = Boolean(p.retrySources?.length)
  if ((!write && !inspect) || (!eligible && !operationId && !uncertain))
    return null
  return (
    <section className="panel">
      <h2>Повторное получение</h2>
      <ErrorBox message={error} />
      {operationId && (
        <div aria-live="polite">
          <p>
            Операция {operationId} · {op?.status ?? 'Проверка состояния'}
          </p>
          {op && (
            <>
              <p>Причина запроса · {op.reason}</p>
              <p>
                Принято {op.submittedAt} ·{' '}
                {op.finishedAt
                  ? 'Завершено ' + op.finishedAt
                  : 'Срок ' + op.expiresAt}
              </p>
              <p>Идентификатор запроса · {op.requestId}</p>
            </>
          )}
          {op?.result && (
            <p>Доступность после проверки · {op.result.availability}</p>
          )}
          {op?.error && <p>Причина завершения · {op.error}</p>}
          {error && !finished && (
            <button onClick={() => setTick((v) => v + 1)}>
              Обновить состояние операции
            </button>
          )}
        </div>
      )}
      {write &&
        (uncertain || (eligible && (!operationId || finished))) &&
        (uncertain || review ? (
          <div>
            <p>Публикация · {p.publicationId}</p>
            <p>Приложение · {p.appId}</p>
            <p>
              Сеть {p.chainId} · Registry {p.registry}
            </p>
            <p>
              {p.chainState} · {p.transport} · {p.availability}
            </p>
            <p>
              Источник ·{' '}
              {(uncertain ? saved?.body.source : source) ||
                'В порядке конфигурации reader'}
            </p>
            <p>Причина · {uncertain ? saved?.body.reason : reason.trim()}</p>
            <button disabled={busy || !ready} onClick={send}>
              {uncertain
                ? 'Проверить исходную команду'
                : 'Подтвердить получение'}
            </button>
            {!uncertain && (
              <button disabled={busy} onClick={() => setReview(false)}>
                Изменить
              </button>
            )}
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              setReview(true)
            }}
          >
            <label>
              Источник данных
              <select
                value={source}
                onChange={(e) => setSource(e.target.value)}
              >
                <option value="">В порядке конфигурации reader</option>
                {p.retrySources?.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Причина запроса
              <textarea
                maxLength={500}
                required
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <button disabled={!ready || !reason.trim()}>
              {p.availability === 'CORRUPT'
                ? 'Проверить независимую копию'
                : 'Повторить получение'}
            </button>
          </form>
        ))}
    </section>
  )
}
