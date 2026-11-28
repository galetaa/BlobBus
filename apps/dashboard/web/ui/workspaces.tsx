import { useWorkspaceList } from './workspace-list'
import { useEffect, useState, useRef } from 'react'
import Link from 'next/link'
import { z } from 'zod'
import { call, short, useWrite, type Session, type Catalog } from './api'
import { ErrorBox, Field, Heading, Loading } from './shared'

const common = z.object({
  id: z.uuid(),
  revision: z.string(),
  appId: z.string(),
  registry: z.string(),
  chainId: z.string(),
  updatedAt: z.string(),
})
const view = common.extend({
  name: z.string(),
  viewKind: z.enum(['EVENTS', 'BENCHMARKS']),
  filters: z.record(z.string(), z.unknown()),
  visibility: z.enum(['PRIVATE', 'WORKSPACE']),
  ownerUserId: z.uuid(),
})
const note = common.extend({
  body: z.string(),
  eventId: z.string(),
  authorUserId: z.uuid(),
})
const item = z.union([view, note]),
  page = z.object({
    items: z.array(item),
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
    consistency: z.literal('LIVE'),
  })
const receipt = z.object({
  operationId: z.uuid(),
  resourceId: z.uuid(),
  deleted: z.boolean(),
  revision: z.string(),
})
type Item = z.infer<typeof item>
type Kind = 'views' | 'notes'
export function Workspaces({
  s,
  c,
  eventId,
}: {
  s: Session
  c: Catalog
  eventId?: string
}) {
  const spaces = useWorkspaceList(s.userId)
  const [chosen, choose] = useState(''),
    [kind, setKind] = useState<Kind>(eventId ? 'notes' : 'views')
  const workspace =
    spaces.data?.items.find((w) => w.id === chosen) ?? spaces.data?.items[0]
  return (
    <>
      <Heading title="Рабочие пространства" />
      <section className="panel form">
        <ErrorBox message={spaces.error} />
        {spaces.data?.hasMore && (
          <button
            type="button"
            disabled={spaces.loading}
            onClick={() => void spaces.more()}
          >
            Загрузить ещё пространства
          </button>
        )}
        {spaces.error && (
          <button onClick={spaces.refresh}>Повторить подключение</button>
        )}
        {!spaces.data && !spaces.error && <Loading />}
        {spaces.data &&
          (workspace ? (
            <Field title="Рабочее пространство">
              <select
                value={workspace.id}
                onChange={(e) => choose(e.target.value)}
              >
                {spaces.data.items.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : (
            <p>Нет доступных рабочих пространств.</p>
          ))}
        {workspace && (
          <div className="actions">
            <button
              aria-pressed={kind === 'views'}
              onClick={() => setKind('views')}
            >
              Представления
            </button>
            {s.scopes.includes('events:read') && (
              <button
                aria-pressed={kind === 'notes'}
                onClick={() => setKind('notes')}
              >
                Заметки событий
              </button>
            )}
          </div>
        )}
      </section>
      {workspace && (
        <Collection
          key={workspace.id + kind + (eventId ?? '')}
          s={s}
          c={c}
          w={workspace.id}
          moderator={workspace.canProvision}
          kind={kind}
          eventId={eventId}
        />
      )}
    </>
  )
}
type Props = {
  s: Session
  c: Catalog
  w: string
  moderator: boolean
  kind: Kind
  eventId?: string
}
function Collection(props: Props) {
  const { s, c, w, kind, eventId, moderator } = props,
    base = 'workspaces/' + w + '/' + kind
  const [rows, setRows] = useState<Item[]>([]),
    [cursor, setCursor] = useState<string>(),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState('')
  const [editor, edit] = useState<Item | 'new' | null>(null),
    [message, setMessage] = useState('')
  const generation = useRef(0),
    busy = useRef(false)
  async function refresh(after?: string) {
    if (busy.current) return
    const ticket = generation.current
    busy.current = true
    try {
      const q = new URLSearchParams({ appId: c.appId })
      if (kind === 'notes' && eventId) q.set('eventId', eventId)
      if (after) q.set('cursor', after)
      const value = await call(base + '?' + q, page)
      if (ticket !== generation.current) return
      setRows((old) => [
        ...new Map(
          [...(after ? old : []), ...value.items].map((v) => [v.id, v]),
        ).values(),
      ])
      setCursor(value.nextCursor)
      setError('')
      setLoaded(true)
    } catch (e) {
      if (ticket === generation.current)
        setError(e instanceof Error ? e.message : 'Ошибка чтения')
    } finally {
      if (ticket === generation.current) busy.current = false
    }
  }
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !editor) void refresh()
    }, 5000)
    return () => {
      generation.current++
      busy.current = false
      window.clearInterval(timer)
    }
  }, [base, eventId, editor])
  return (
    <>
      <section className="panel form">
        <div className="paneltitle">
          <h2>
            {kind === 'notes' ? 'Заметки событий' : 'Сохранённые представления'}
          </h2>
          <button onClick={() => void refresh()}>Обновить список</button>
        </div>
        <div className="actions">
          <button
            onClick={() => {
              edit('new')
              setMessage('')
            }}
          >
            {kind === 'notes' ? 'Добавить заметку' : 'Создать представление'}
          </button>
        </div>
        {eventId && kind === 'notes' && <p>Событие {short(eventId)}</p>}
        <ErrorBox message={error} />
        {!loaded && !error && <Loading />}
        {loaded && rows.length === 0 && (
          <p>
            {kind === 'notes' ? 'Заметок пока нет.' : 'Представлений пока нет.'}
          </p>
        )}
        {rows.map((row) => (
          <article key={row.id} className="publication">
            {'body' in row ? (
              <>
                <h3>Заметка · {short(row.eventId)}</h3>
                <p>{row.body}</p>
                <Link href={'/events/' + row.eventId}>
                  Открыть событие в reader
                </Link>
              </>
            ) : (
              <>
                <h3>{row.name}</h3>
                <p>
                  {row.visibility === 'PRIVATE' ? 'Личное' : 'Общее'} ·{' '}
                  {row.viewKind}
                </p>
                <details>
                  <summary>Фильтры</summary>
                  <pre>{JSON.stringify(row.filters, null, 2)}</pre>
                </details>
                {row.filters.schemaVersion !== 1 && (
                  <p>Версия фильтра не поддерживается. Доступно чтение.</p>
                )}
              </>
            )}
            <p>Версия {row.revision}</p>
            {(('body' in row ? row.authorUserId : row.ownerUserId) ===
              s.userId ||
              (moderator &&
                ('body' in row || row.visibility === 'WORKSPACE'))) && (
              <button
                onClick={() => {
                  edit(row)
                  setMessage('')
                }}
              >
                Открыть для изменения
              </button>
            )}
          </article>
        ))}
        {cursor && (
          <button onClick={() => void refresh(cursor)}>Показать ещё</button>
        )}
        {message && <p role="status">{message}</p>}
      </section>
      {editor && (
        <DocumentForm
          key={typeof editor === 'string' ? 'new' : editor.id}
          {...props}
          row={editor === 'new' ? null : editor}
          base={base}
          close={() => edit(null)}
          done={(r) => {
            setMessage(
              r.deleted
                ? 'Удаление подтверждено.'
                : 'Сохранена версия ' + r.revision + '.',
            )
            edit(null)
          }}
        />
      )}
    </>
  )
}
function DocumentForm({
  s,
  c,
  eventId,
  kind,
  row,
  base,
  close,
  done,
}: Props & {
  row: Item | null
  base: string
  close: () => void
  done: (v: z.infer<typeof receipt>) => void
}) {
  const w = useWrite(s.csrfToken),
    [current, setCurrent] = useState(row),
    [compare, setCompare] = useState<Item | null>(null),
    [error, setError] = useState('')
  const [title, setTitle] = useState(row && 'name' in row ? row.name : ''),
    [visibility, setVisibility] = useState(
      row && 'visibility' in row ? row.visibility : 'PRIVATE',
    ),
    [type, setType] = useState(
      row && 'viewKind' in row ? row.viewKind : 'EVENTS',
    )
  const [filters, setFilters] = useState(
    JSON.stringify(
      row && 'filters' in row
        ? row.filters
        : { schemaVersion: 1, appId: c.appId },
      null,
      2,
    ),
  )
  const [body, setBody] = useState(row && 'body' in row ? row.body : ''),
    [event, setEvent] = useState(
      row && 'eventId' in row ? row.eventId : (eventId ?? ''),
    ),
    [reason, setReason] = useState(''),
    [deleting, del] = useState(false)
  const path = base + (row ? '/' + row.id : ''),
    ctx = { appId: c.appId, registry: c.registry, chainId: c.chainId }
  const legacy =
    current && 'filters' in current && current.filters.schemaVersion !== 1
  const moderatorEdit =
    row &&
    ('authorUserId' in row ? row.authorUserId : row.ownerUserId) !== s.userId
  async function submit() {
    setError('')
    const extra = reason ? { reason } : {}
    if (deleting && current) {
      await w.run(
        path + '?expectedRevision=' + current.revision,
        receipt,
        'DELETE',
        undefined,
        done,
        { 'x-operation-reason': "UTF-8''" + encodeURIComponent(reason) },
      )
      return
    }
    let fields
    if (kind === 'notes')
      fields = current ? { body, ...extra } : { ...ctx, eventId: event, body }
    else {
      let parsed
      try {
        parsed = JSON.parse(filters)
      } catch {
        setError('Проверьте синтаксис JSON фильтра.')
        return
      }
      fields = current
        ? { name: title, visibility, filters: parsed, ...extra }
        : { ...ctx, name: title, visibility, viewKind: type, filters: parsed }
    }
    await w.run(
      path,
      receipt,
      current ? 'PATCH' : 'POST',
      current ? { ...fields, expectedRevision: current.revision } : fields,
      done,
    )
  }
  return (
    <form
      className="panel form"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <h2>
        {deleting
          ? 'Подтвердить удаление'
          : kind === 'notes'
            ? 'Текст заметки'
            : 'Параметры представления'}
      </h2>
      <fieldset disabled={w.busy || w.uncertain}>
        {!deleting &&
          (kind === 'notes' ? (
            <>
              <Field title="Event ID заметки">
                <input
                  value={event}
                  readOnly={Boolean(row)}
                  required
                  pattern="0x[0-9a-f]{64}"
                  onChange={(e) => setEvent(e.target.value)}
                />
              </Field>
              <Field title="Текст заметки">
                <textarea
                  value={body}
                  required
                  onChange={(e) => setBody(e.target.value)}
                />
              </Field>
            </>
          ) : (
            <>
              <Field title="Название представления">
                <input
                  value={title}
                  required
                  maxLength={120}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <Field title="Тип представления">
                <select
                  value={type}
                  disabled={Boolean(row)}
                  onChange={(e) =>
                    setType(
                      e.target.value === 'BENCHMARKS' ? 'BENCHMARKS' : 'EVENTS',
                    )
                  }
                >
                  <option value="EVENTS">События</option>
                  <option value="BENCHMARKS">Эксперименты</option>
                </select>
              </Field>
              <Field title="Видимость">
                <select
                  value={visibility}
                  disabled={Boolean(moderatorEdit)}
                  onChange={(e) =>
                    setVisibility(
                      e.target.value === 'PRIVATE' ? 'PRIVATE' : 'WORKSPACE',
                    )
                  }
                >
                  <option value="PRIVATE">Только мне</option>
                  <option value="WORKSPACE">Членам пространства</option>
                </select>
              </Field>
              <Field title="Фильтры в формате JSON">
                <textarea
                  value={filters}
                  rows={5}
                  required
                  onChange={(e) => setFilters(e.target.value)}
                />
              </Field>
            </>
          ))}
        {(deleting || moderatorEdit) && (
          <Field title="Причина изменения">
            <input
              value={reason}
              required
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />
          </Field>
        )}
      </fieldset>
      <ErrorBox message={error || w.error} />
      {w.code === 'REVISION_CONFLICT' && (
        <button
          type="button"
          onClick={() => {
            void call(path, item).then(setCompare, (e) => setError(e.message))
          }}
        >
          Сравнить с сохранённой версией
        </button>
      )}
      {compare && (
        <div>
          <p>Версия {compare.revision}</p>
          {'body' in compare ? (
            <p>{compare.body}</p>
          ) : (
            <>
              <p>
                {compare.name} · {compare.visibility}
              </p>
              <pre>{JSON.stringify(compare.filters, null, 2)}</pre>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setCurrent(compare)
              setCompare(null)
            }}
          >
            Применить мои изменения к этой версии
          </button>
        </div>
      )}
      <div className="actions">
        <button disabled={w.busy || Boolean(legacy)}>
          {w.uncertain
            ? 'Повторить команду'
            : deleting
              ? 'Удалить запись'
              : 'Сохранить запись'}
        </button>
        {row && !deleting && (
          <button
            type="button"
            disabled={w.busy || w.uncertain || Boolean(legacy)}
            onClick={() => del(true)}
          >
            Удалить…
          </button>
        )}
        <button type="button" disabled={w.busy || w.uncertain} onClick={close}>
          Отмена
        </button>
      </div>
    </form>
  )
}
