import { commandId } from './command-id'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { benchmarkExportOperation } from '@blobbus/config/benchmark-view'
import { ApiError, call, type Session } from './api'
import { ErrorBox, Field } from './shared'

const ticket = z.object({
  key: z.uuid(),
  reason: z.string().min(1).max(500),
  includePayload: z.boolean(),
  operationId: z.uuid().optional(),
})
type Ticket = z.infer<typeof ticket>

export function BenchmarkExport({
  id,
  s,
  refresh,
}: {
  id: string
  s: Session
  refresh: () => void
}) {
  const storage = 'bb-export/' + s.userId + '/' + id
  const [pending, setPending] = useState<Ticket | null>(null),
    [reason, setReason] = useState(''),
    [includePayload, setPayload] = useState(false),
    [error, setError] = useState(''),
    [state, setState] = useState(''),
    [busy, setBusy] = useState(false),
    [ready, setReady] = useState(false)
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    const value = sessionStorage.getItem(storage)
    if (value) {
      try {
        const saved = ticket.parse(JSON.parse(value))
        setPending(saved)
        setReason(saved.reason)
        setPayload(saved.includePayload)
      } catch {
        sessionStorage.removeItem(storage)
      }
    }
    setReady(true)
  }, [storage])
  useEffect(() => {
    if (!pending?.operationId) return
    let active = true,
      timer: ReturnType<typeof setTimeout>
    const operationId = pending.operationId
    async function poll() {
      try {
        const op = await call(
          'operations/' + operationId,
          benchmarkExportOperation,
        )
        if (!active) return
        if (op.target.runId !== id)
          throw Error('Операция относится к другому прогону.')
        setError('')
        if (op.status === 'SUCCEEDED' || op.status === 'FAILED') {
          sessionStorage.removeItem(storage)
          setPending(null)
          if (op.status === 'FAILED') {
            setState('')
            setError(
              'Сборка архива завершилась ошибкой. Проверьте файлы серии и повторите экспорт.',
            )
          } else {
            setState('Архив готов к скачиванию.')
            latest.current()
          }
          return
        }
        setState(
          op.status === 'PENDING'
            ? 'Экспорт в очереди.'
            : 'Идёт сборка архива.',
        )
      } catch (e) {
        if (!active) return
        setError(e instanceof Error ? e.message : 'Ошибка проверки операции')
        if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          sessionStorage.removeItem(storage)
          setPending(null)
          setState('')
          return
        }
      }
      timer = setTimeout(poll, 1500)
    }
    void poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [pending?.operationId, storage, id])
  async function submit() {
    const req = pending ?? { key: commandId(), reason, includePayload }
    setBusy(true)
    setError('')
    setState('')
    try {
      sessionStorage.setItem(storage, JSON.stringify(req))
      setPending(req)
      const op = await call(
        'benchmark-runs/' + id + '/exports',
        benchmarkExportOperation,
        'POST',
        {
          format: 'research-bundle',
          reason: req.reason,
          includePayload: req.includePayload,
        },
        { 'x-csrf-token': s.csrfToken, 'idempotency-key': req.key },
      )
      const accepted = { ...req, operationId: op.operationId }
      sessionStorage.setItem(storage, JSON.stringify(accepted))
      setPending(accepted)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Ошибка запроса')
      if (e instanceof ApiError && e.status < 500) {
        sessionStorage.removeItem(storage)
        setPending(null)
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <form
      className="panel form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <h2>Экспорт исследования</h2>
      <Field title="Причина экспорта">
        <input
          required
          maxLength={500}
          value={reason}
          disabled={!!pending || busy}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
      {s.scopes.includes('payload:read') && (
        <label>
          <input
            type="checkbox"
            checked={includePayload}
            disabled={!!pending || busy}
            onChange={(e) => setPayload(e.target.checked)}
          />{' '}
          Включить содержимое синтетических событий
        </label>
      )}
      <button
        disabled={!ready || busy || !!pending?.operationId || !reason.trim()}
      >
        {pending && !pending.operationId
          ? 'Повторить запрос архива'
          : 'Собрать ZIP'}
      </button>
      {state && <p role="status">{state}</p>}
      <ErrorBox message={error} />
    </form>
  )
}
