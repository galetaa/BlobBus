import { useState, useEffect, useRef, type ReactNode } from 'react'
import type { z } from 'zod'
import { ApiError, call } from './api'
import { ErrorBox, Field } from './shared'

type Page = {
  snapshot: { id: string; createdAt: string }
  totalMatched: string
  nextCursor?: string
}

export function useEventPage<T extends Page>(
  id: string,
  collection: 'events' | 'lanes' | 'signatures' | 'occurrences' | 'dlq',
  schema: z.ZodType<T>,
  initialFilters: Record<string, string> = {},
) {
  const [first, setFirst] = useState<T>()
  const [page, setPage] = useState<T>()
  const [cursors, setCursors] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [expired, setExpired] = useState(false)

  const [filters, setFilters] = useState<Record<string, string>>(initialFilters)
  async function load(target: number, reset = false, selection = filters) {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      // Page one has no incoming cursor. Check its issued continuation before
      // reusing the first response, so Back also enforces expiry and current grants.
      const returningToFirst = target === 0 && !reset && first !== undefined
      const cursor = returningToFirst
        ? first.nextCursor
        : target === index + 1
          ? page?.nextCursor
          : cursors[target - 1]
      const query = new URLSearchParams({ limit: '20' })
      if (cursor) query.set('cursor', cursor)
      else
        for (const [key, value] of Object.entries(selection))
          query.set(key, value)
      const checked = await call(
        (collection === 'dlq'
          ? 'subscriptions/' + encodeURIComponent(id) + '/dlq'
          : collection === 'events' || collection === 'lanes'
            ? collection
            : 'events/' + id + '/' + collection) +
          '?' +
          query,
        schema,
      )
      if (returningToFirst && checked.snapshot.id !== first.snapshot.id)
        throw new ApiError('CURSOR_CONTEXT_MISMATCH', 409)
      const next = returningToFirst ? first : checked
      setPage(next)
      setIndex(target)
      setExpired(false)
      if (reset || !first) {
        setFilters(selection)
        setFirst(next)
        setCursors([])
      } else if (cursor && target === cursors.length + 1) {
        setCursors([...cursors, cursor])
      }
    } catch (e) {
      setError((e as Error).message)
      if (
        e instanceof ApiError &&
        (e.status === 409 ||
          e.status === 410 ||
          e.status === 403 ||
          e.status === 401 ||
          e.status === 404)
      ) {
        setExpired(true)
        setPage(undefined)
        setFirst(undefined)
        setCursors([])
      }
    } finally {
      setBusy(false)
    }
  }
  return { page, index, busy, error, expired, load, collection }
}

export function useCataloguePage<T extends Page>(
  collection: 'events' | 'lanes',
  schema: z.ZodType<T>,
  selection: Record<string, string>,
) {
  const state = useEventPage('', collection, schema, selection)
  const started = useRef(false)
  useEffect(() => {
    if (!started.current) {
      started.current = true
      void state.load(0, true, selection)
    }
  }, [selection, state])
  return state
}

export function PageControls({
  state,
  label,
  filterForm,
}: {
  state: ReturnType<typeof useEventPage<Page>>
  label: string
  filterForm?: ReactNode
}) {
  const { page, index, busy, expired, load, error } = state
  return (
    <div>
      {filterForm ?? (
        <details>
          <summary>
            Фильтр{' '}
            {state.collection === 'signatures' ? 'подписей' : 'включений'}
          </summary>
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault()
              const values: Record<string, string> = {}
              for (const [key, value] of new FormData(e.currentTarget))
                if (typeof value === 'string' && value !== '')
                  values[key] = value
              void load(0, true, values)
            }}
          >
            {state.collection === 'signatures' ? (
              <>
                <Field title="Результат подписи">
                  <select name="cryptoResult">
                    <option value="">Все результаты</option>
                    {['VALID', 'INVALID', 'UNVERIFIED'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </Field>
                <Field title="Хеш искомой подписи">
                  <input name="signatureHash" pattern="0x[0-9a-f]{64}" />
                </Field>
              </>
            ) : (
              <>
                <Field title="Состояние включения">
                  <select name="chainState">
                    <option value="">Все состояния</option>
                    {['INCLUDED', 'FINALIZED', 'ORPHANED'].map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                </Field>
                <Field title="Доступность данных">
                  <select name="availability">
                    <option value="">Любая</option>
                    {['UNKNOWN', 'AVAILABLE', 'UNAVAILABLE', 'CORRUPT'].map(
                      (v) => (
                        <option key={v}>{v}</option>
                      ),
                    )}
                  </select>
                </Field>
                <Field title="Транспорт включения">
                  <select name="transport">
                    <option value="">Любой</option>
                    <option>BLOB</option>
                    <option>CALLDATA</option>
                  </select>
                </Field>
                <Field title="С блока">
                  <input
                    name="blockFrom"
                    inputMode="numeric"
                    pattern="0|[1-9][0-9]{0,19}"
                  />
                </Field>
                <Field title="По блок включительно">
                  <input
                    name="blockTo"
                    inputMode="numeric"
                    pattern="0|[1-9][0-9]{0,19}"
                  />
                </Field>
                <Field title="Хеш транзакции">
                  <input name="txHash" pattern="0x[0-9a-f]{64}" />
                </Field>
              </>
            )}
            <button type="submit" disabled={busy}>
              Применить фильтр
            </button>
          </form>
        </details>
      )}
      {page && (
        <p aria-live="polite">
          Страница {index + 1} · Всего {page.totalMatched} · Снимок{' '}
          <time dateTime={page.snapshot.createdAt}>
            {page.snapshot.createdAt}
          </time>
        </p>
      )}
      <div className="actions">
        {!page ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void load(0, true)}
          >
            {expired ? 'Открыть новый снимок' : label}
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={busy || index === 0}
              onClick={() => void load(index - 1)}
            >
              Предыдущая страница
            </button>
            <button
              type="button"
              disabled={busy || !page.nextCursor}
              onClick={() => void load(index + 1)}
            >
              Следующая страница
            </button>
          </>
        )}
      </div>
      {busy && <p role="status">Загрузка страницы…</p>}
      <ErrorBox message={error} />
    </div>
  )
}
