import Link from 'next/link'
import { sha256 } from '@noble/hashes/sha256'
import { JobDelivery } from './job-delivery'
import { useRouter } from 'next/router'
import { useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  call,
  date,
  detail,
  draft,
  receipt,
  short,
  useRead,
  useWrite,
  type Catalog,
  type Draft,
  type Session,
} from './api'
import { Copy, ErrorBox, Field, Heading, Loading, SnapshotStatus, State } from './shared'
import { useActivePolling } from './use-active-polling'

const serviceClassName = (value: number) => ({ 1: 'Срочный', 2: 'Обычный', 3: 'Фоновый' })[value] ?? 'Класс ' + value

function QueueProgress({ draft: item, page }: { draft: Draft; page: z.infer<typeof list> }) {
  const [tone, label] = deliveryLabel(item, page)
  const state = page.states[item.publishedEventId ?? '']
  const completed = state === 'APPLIED' || state === 'ACKNOWLEDGED'
  return <div className="queue-progress">
    <div className={'queue-progress-track ' + tone} aria-hidden="true">
      <i className="complete" /><span className={item.state === 'PUBLISHED' ? 'complete' : ''} />
      <i className={item.state === 'PUBLISHED' ? 'complete' : ''} /><span className={completed ? 'complete' : ''} />
      <i className={completed ? 'complete' : ''} />
    </div>
    <span className={'desk-state ' + tone}>{label}</span>
  </div>
}

type Props = { s: Session; c: Catalog }
function mayWrite(s: Session) {
  return (
    ['owner', 'operator'].includes(s.role) && s.scopes.includes('jobs:write')
  )
}
const list = z.object({
  items: z.array(draft),
  people: z.record(z.string(), z.string()),
  states: z.record(z.string(), z.enum(['WAITING', 'APPLIED', 'ACKNOWLEDGED'])),
  receiptSource: z.enum([
    'AVAILABLE',
    'UNAVAILABLE',
    'RESTRICTED',
    'NOT_CONFIGURED',
  ]),
  totalMatched: z.string(),
  snapshotAt: z.string(),
  nextCursor: z.string().optional(),
})
function deliveryLabel(item: Draft, page: z.infer<typeof list>) {
  if (item.state === 'DRAFT') return ['draft', 'Черновик']
  const state = page.states[item.publishedEventId ?? '']
  if (state === 'ACKNOWLEDGED') return ['done', 'Доставлено']
  if (state === 'APPLIED') return ['done', 'Сохранено получателем']
  if (state === 'WAITING') return ['pending', 'Ожидает получателя']
  return [
    'unknown',
    {
      UNAVAILABLE: 'Получатель недоступен',
      NOT_CONFIGURED: 'Получатель не подключён',
      RESTRICTED: 'Передано на публикацию',
      AVAILABLE: 'Передано на публикацию',
    }[page.receiptSource],
  ]
}
export function JobList({ s, c, active }: Props & { active: boolean }) {
  const router = useRouter(),
    search = String(router.query.search ?? ''),
    state = String(router.query.state ?? ''),
    cursor = String(router.query.cursor ?? '')
  const defaultMine = mayWrite(s) && !s.scopes.includes('jobs:publish')
  const mine = router.query.view ? router.query.view === 'mine' : defaultMine
  const [term, setTerm] = useState(search)
  const query = new URLSearchParams(
    cursor
      ? { cursor }
      : {
          appId: c.appId,
          limit: '50',
          ...(mine ? { mine: '1' } : {}),
          ...(search ? { search } : {}),
          ...(state ? { state } : {}),
        },
  )
  const result = useRead(
    () => call('jobs/queue?' + query, list),
    query.toString(),
  )
  const refresh = useRef(result.refreshMetadata)
  refresh.current = result.refreshMetadata
  const auto = active && !cursor && !!result.data && !result.data.nextCursor
  useEffect(() => {
    if (!auto) return
    const update = () => {
      if (!document.hidden) refresh.current()
    }
    const timer = window.setInterval(update, 15000)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [auto])
  useEffect(() => setTerm(search), [search])
  const href = (
    search: string,
    state: string,
    cursor?: string,
    own = mine,
  ) => ({
    pathname: '/jobs',
    query: {
      view: own ? 'mine' : 'all',
      ...(search ? { search } : {}),
      ...(state ? { state } : {}),
      ...(cursor ? { cursor } : {}),
    },
  })
  return (
    <>
      <Heading title="Задания">
        {mayWrite(s) && (
          <Link className="primary" href="/jobs/new">
            <span aria-hidden="true">＋</span> Новое задание
          </Link>
        )}
      </Heading>
      <p className="page-intro">Подготовьте задание и проследите его путь до получателя.</p>
      <section className="panel desk-queue" aria-label="Очередь заданий">
        <nav className="desk-views" aria-label="Состав очереди">
          <Link
            href={href(search, state, undefined, true)}
            aria-current={mine ? 'page' : undefined}
          >
            Мои задания
          </Link>
          <Link
            href={href(search, state, undefined, false)}
            aria-current={!mine ? 'page' : undefined}
          >
            Вся очередь
          </Link>
        </nav>
        <form
          className="toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            void router.push(href(term, state))
          }}
        >
          <Field title="Поиск">
            <input
              type="search"
              placeholder="Название или Job ID"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
          </Field>
          <Field title="Публикация">
            <select
              value={state}
              onChange={(e) => void router.push(href(term, e.target.value))}
            >
              <option value="">Все задания</option>
              <option value="DRAFT">Черновики</option>
              <option value="PUBLISHED">Опубликованные</option>
            </select>
          </Field>
          <button>Найти</button>
          <button
            className="desk-refresh"
            type="button"
            onClick={result.refreshMetadata}
          >
            Обновить
          </button>
          {(search || state) && <Link className="filter-reset" href={href('', '')}>Сбросить фильтры</Link>}
        </form>
        <ErrorBox message={result.error} />
        {result.stale && <SnapshotStatus lastSuccessAt={result.lastSuccessAt} stale />}
        {!result.error && !result.data && <Loading />}
        {result.data && (
          <>
            {result.data.items.length ? (
              <table className="desk-table">
                <thead>
                  <tr>
                    {[
                      'Задание',
                      'Инициатор',
                      'Узел',
                      'Состояние',
                      'Изменено',
                    ].map((label) => (
                      <th scope="col" key={label}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.data.items.map((d) => {
                    const page = result.data!
                    return (
                      <tr key={d.draftId}>
                        <td>
                          <Link
                            className="desk-job"
                            href={'/jobs/' + d.draftId}
                          >
                            {d.title}
                          </Link>
                          <small>{d.jobId}</small>
                        </td>
                        <td data-label="Инициатор">
                          {page.people[d.createdBy] ?? 'Участник приложения'}
                        </td>
                        <td data-label="Узел">
                          {d.executorId}
                          <small>{d.requestedUnits} ед. работы</small>
                        </td>
                        <td data-label="Состояние">
                          <QueueProgress draft={d} page={page} />
                        </td>
                        <td data-label="Изменено">
                          <time dateTime={d.updatedAt}>
                            {date(d.updatedAt)}
                          </time>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            ) : (
              <div className="empty queue-empty">
                <svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true"><rect x="13" y="8" width="38" height="48" rx="9" stroke="currentColor" strokeWidth="1.6"/><path d="M23 23h18M23 31h13M23 39h8" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/><circle cx="47" cy="45" r="11" fill="var(--surface)" stroke="currentColor" strokeWidth="1.6"/><path d="M47 40v10M42 45h10" stroke="currentColor" strokeWidth="1.6"/></svg>
                <h3>
                  {search || state
                    ? 'Заданий по фильтру нет'
                    : 'Заданий пока нет'}
                </h3>
                <p>
                  {search || state
                    ? 'Измените условия поиска.'
                    : mine
                      ? 'Создайте первое задание. До публикации его можно свободно изменить.'
                      : 'Создайте первое задание. До публикации его можно свободно изменить.'}
                </p>
                {!search && !state && mayWrite(s) && <Link className="primary" href="/jobs/new">Создать первое задание</Link>}
                {!search && !state && <ol className="empty-steps"><li><b>1</b> Подготовьте данные</li><li><b>2</b> Опубликуйте задание</li><li><b>3</b> Проверьте доставку</li></ol>}
              </div>
            )}
            <footer className="listfoot">
              Заданий по фильтру: {result.data.totalMatched} · Обновлено{' '}
              {date(result.data.snapshotAt)}
              {auto && <span className="live-refresh"><i aria-hidden="true" /> Обновляется автоматически</span>}{' '}
              {result.data.nextCursor && (
                <Link href={href(search, state, result.data.nextCursor)}>
                  Следующая страница
                </Link>
              )}
            </footer>
          </>
        )}
      </section>
    </>
  )
}
function laneIndex(c: Catalog, d?: Draft) {
  return Math.max(
    0,
    c.lanes.findIndex(
      (l) =>
        d &&
        l.producer === d.producer &&
        l.streamId === d.streamId &&
        l.producerEpoch === d.producerEpoch,
    ),
  )
}
export function JobForm({
  s,
  c,
  d,
  copy = false,
}: Props & { d?: Draft; copy?: boolean }) {
  const router = useRouter(),
    w = useWrite(s.csrfToken),
    [lane, setLane] = useState(laneIndex(c, d))
  const [kind, setKind] = useState(
      d?.serviceClass ?? c.lanes[lane]?.serviceClasses[0],
    ),
    l = c.lanes[lane]
  const [text, set] = useState({
    jobId: copy ? '' : (d?.jobId ?? ''),
    title: d?.title ?? '',
    executorId: d?.executorId ?? '',
    taskDigest: d?.taskDigest ?? '',
    requestedUnits: d?.requestedUnits ?? '1',
    reason: '',
  })
  const [hashing, setHashing] = useState(false)
  const [fileError, setFileError] = useState('')
  const [inputMode, setInputMode] = useState<'file' | 'hash'>(d ? 'hash' : 'file')
  const [fileName, setFileName] = useState('')
  useEffect(() => {
    if (!d || copy) set((previous) => ({ ...previous, jobId: previous.jobId ||
      'job-' + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('') }))
  }, [d, copy])
  async function readInput(file?: File) {
    if (!file) return
    setFileError('')
    setFileName(file.name)
    set((previous) => ({ ...previous, taskDigest: '' }))
    if (file.size > 32 * 1024 * 1024) {
      setFileError('Для файла больше 32 МиБ введите готовый хеш в поле ниже.')
      return
    }
    setHashing(true)
    try {
      // Pure browser hashing also works for an explicitly configured HTTP LAN client.
      const digest = sha256(new Uint8Array(await file.arrayBuffer()))
      const hex = Array.from(digest, (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('')
      set((previous) => ({ ...previous, taskDigest: '0x' + hex }))
      setErrors((previous) => ({ ...previous, taskDigest: '' }))
    } catch {
      setFileError(
        'Не удалось прочитать файл. Выберите его ещё раз или введите готовый хеш.',
      )
    } finally {
      setHashing(false)
    }
  }
  const [base, setBase] = useState(d?.revision),
    [current, setCurrent] = useState<Draft>(),
    [conflictError, setConflictError] = useState('')
  const [errors, setErrors] = useState<
    Partial<Record<keyof typeof text, string>>
  >({})
  const identifierHint =
    'Используйте латинские буквы, цифры, точку, двоеточие, дефис или подчёркивание.'
  const edit = d && !copy
  if (!mayWrite(s) || !l)
    return (
      <ErrorBox message="Создание и изменение заданий недоступно для этой учётной записи." />
    )
  function input(
    k: keyof typeof text,
    label: string,
    props: { pattern?: string; maxLength?: number; placeholder?: string } = {},
    hint?: string,
  ) {
    function validate(field: HTMLInputElement) {
      let message = field.validationMessage
      if (field.validity.valueMissing)
        message = 'Заполните поле «' + label + '».'
      if (field.validity.patternMismatch) message = hint ?? message
      setErrors((previous) => ({ ...previous, [k]: message }))
    }
    return (
      <Field title={label} error={errors[k]}>
        <input
          required
          value={text[k]}
          onInvalid={(e) => validate(e.currentTarget)}
          onChange={(e) => {
            set({ ...text, [k]: e.target.value })
            if (errors[k]) validate(e.currentTarget)
          }}
          {...props}
        />
      </Field>
    )
  }
  return (
    <>
      <Link href={d ? '/jobs/' + d.draftId : '/jobs'}>К заданиям</Link>
      <Heading title={edit ? 'Изменить задание' : 'Новое задание'} />
      <p className="page-intro">Сначала сохраните черновик. Отправка начнётся после отдельного подтверждения.</p>
      <form
        className="panel form job-editor"
        onSubmit={(e) => {
          e.preventDefault()
          const { reason, ...rest } = text
          const body = {
            ...rest,
            producer: l.producer,
            producerEpoch: l.producerEpoch,
            streamId: l.streamId,
            serviceClass: kind,
          }
          void w.run(
            'jobs/drafts' + (edit ? '/' + d.draftId : ''),
            receipt,
            edit ? 'PATCH' : 'POST',
            edit
              ? { expectedRevision: base, reason, changes: body }
              : { ...body, appId: c.appId },
            (r) => void router.push('/jobs/' + r.draftId),
          )
        }}
      >
        <fieldset disabled={w.busy || w.uncertain || hashing}>
          <legend className="sr-only">Параметры задания</legend>
          <section className="editor-section">
            <div className="section-heading"><span className={'step-number ' + (text.title && text.executorId ? 'complete' : '')}>1</span><div><h2>Что нужно передать</h2><p>Название поможет найти задание, идентификатор исполнителя укажет адресата.</p></div></div>
            {input('title', 'Название', { maxLength: 120, placeholder: 'Например, расчёт траектории' })}
            {input(
              'executorId',
              'Исполнитель',
              {
                maxLength: 64,
                pattern: '[A-Za-z0-9._:\\-]+',
                placeholder: 'Например, gpu-node-01',
              },
              identifierHint,
            )}
          </section>
          <section className="editor-section">
            <div className="section-heading"><span className={'step-number ' + (/^0x[0-9a-f]{64}$/.test(text.taskDigest) ? 'complete' : '')}>2</span><div><h2>Данные задания</h2><p>Файл остаётся на вашем устройстве. В событие попадёт его контрольная сумма.</p></div></div>
            <div className="input-method" aria-label="Способ ввода данных">
              <button type="button" aria-pressed={inputMode === 'file'} onClick={() => setInputMode('file')}>Выбрать файл</button>
              <button type="button" aria-pressed={inputMode === 'hash'} onClick={() => setInputMode('hash')}>Ввести хеш</button>
            </div>
            <div className="file-drop" hidden={inputMode !== 'file'} onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
              e.preventDefault()
              if (!w.busy && !w.uncertain && !hashing) void readInput(e.dataTransfer.files[0])
            }}>
              <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M16 22V5m-6 6 6-6 6 6M5 21v6h22v-6"/></svg>
              <strong>{fileName || 'Перетащите файл сюда'}</strong>
              <Field title="Входной файл расчёта">
            <input
              type="file"
              aria-describedby="input-digest-note"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                void readInput(file)
              }}
            />
              </Field>
              <small>До 32 МиБ</small>
            </div>
          <small id="input-digest-note" role="status">
            {hashing
              ? 'Вычисляется SHA-256…'
              : text.taskDigest && inputMode === 'file' ? 'Контрольная сумма готова' : ''}
          </small>
          <ErrorBox message={fileError} />
          <div hidden={inputMode !== 'hash'}>
          {input(
            'taskDigest',
            'Хеш входного задания',
            {
              pattern: '0x[0-9a-f]{64}',
              placeholder: '0x и 64 шестнадцатеричных символа',
            },
            'Введите 0x и 64 шестнадцатеричных символа в нижнем регистре.',
          )}
          </div>
          {inputMode === 'file' && !text.taskDigest && <p className="muted">Выберите файл или переключитесь на ввод готового хеша.</p>}
          </section>
          <section className="editor-section">
            <div className="section-heading"><span className="step-number">3</span><div><h2>Параметры отправки</h2><p>Планировщик учитывает приоритет, порядок событий и долю производителя.</p></div></div>
            <div className="pair">
          {input(
            'requestedUnits',
            'Единицы работы',
            {
              pattern: '[1-9][0-9]{0,19}',
              maxLength: 20,
            },
            'Введите целое положительное число без начальных нулей.',
          )}
          <Field title="Приоритет">
            <select value={kind} onChange={(e) => setKind(Number(e.target.value))}>
              {l.serviceClasses.map((k) => <option key={k} value={k}>{serviceClassName(k)}</option>)}
            </select>
          </Field>
            </div>
          <details className="editor-advanced"><summary>Идентификатор и поток</summary>
          {input('jobId', 'Job ID', { maxLength: 64, pattern: '[A-Za-z0-9._:\\-]+' }, identifierHint)}
          <Field title="Поток">
            <select
              value={lane}
              onChange={(e) => {
                const n = Number(e.target.value)
                setLane(n)
                setKind(c.lanes[n].serviceClasses[0])
              }}
            >
              {c.lanes.map((v, i) => (
                <option value={i} key={i}>
                  {short(v.streamId)} · {short(v.producer)} · эпоха{' '}
                  {v.producerEpoch}
                </option>
              ))}
            </select>
          </Field>
          </details>
          </section>
          {edit && input('reason', 'Причина изменения', { maxLength: 500 })}
        </fieldset>
        <ErrorBox message={w.error} />
        {w.code === 'REVISION_CONFLICT' && edit && (
          <div className="confirm">
            <h3>Изменение версии</h3>
            <button
              type="button"
              onClick={async () => {
                try {
                  setCurrent(
                    (await call('jobs/drafts/' + d.draftId, detail)).draft,
                  )
                } catch (e) {
                  setConflictError((e as Error).message)
                }
              }}
            >
              Прочитать актуальную версию
            </button>
            <ErrorBox message={conflictError} />
            {current && (
              <>
                <p>
                  {current.title} · версия {current.revision}
                </p>
                <pre>
                  {JSON.stringify(
                    {
                      jobId: current.jobId,
                      executorId: current.executorId,
                      requestedUnits: current.requestedUnits,
                      taskDigest: current.taskDigest,
                      producer: current.producer,
                      streamId: current.streamId,
                      producerEpoch: current.producerEpoch,
                      serviceClass: current.serviceClass,
                    },
                    null,
                    2,
                  )}
                </pre>
                {current.state === 'DRAFT' && base !== current.revision && (
                  <button
                    type="button"
                    onClick={() => setBase(current.revision)}
                  >
                    Использовать версию {current.revision}
                  </button>
                )}
              </>
            )}
          </div>
        )}
        <button className="primary" disabled={w.busy || hashing || !text.taskDigest}>
          {w.uncertain ? 'Повторить сохранение' : 'Сохранить черновик'}
        </button>
      </form>
    </>
  )
}
export function JobDetail({
  s,
  c,
  id,
  mode,
  active = true,
}: Props & { id: string; mode?: string; active?: boolean }) {
  const router = useRouter(),
    r = useRead(
      () => call('jobs/drafts/' + encodeURIComponent(id), detail),
      id + ':' + (mode ?? ''),
    ),
    w = useWrite(s.csrfToken)
  const [action, setAction] = useState(''),
    [reason, setReason] = useState('')
  useActivePolling(r.refreshMetadata, id, !!r.error, active && r.data?.draft.state === 'PUBLISHED')
  useEffect(() => {
    if (action) document.getElementById('job-confirmation')?.scrollIntoView({ block: 'center' })
  }, [action])
  if (r.error && !r.data) return <ErrorBox message={r.error} />
  if (!r.data) return <Loading />
  const d = r.data.draft,
    published = d.state === 'PUBLISHED'
  if ((mode === 'edit' && !published) || mode === 'copy')
    return <JobForm key={id + mode} s={s} c={c} d={d} copy={mode === 'copy'} />
  const admission = r.data.publicationStatus?.admission
  const publish =
    ['owner', 'operator'].includes(s.role) &&
    s.scopes.includes('jobs:publish') &&
    s.jobGrants.some(
      (g) =>
        g.appId === d.appId &&
        g.producer === d.producer &&
        g.producerEpoch === d.producerEpoch &&
        g.streamIds.includes(d.streamId) &&
        g.serviceClasses.includes(d.serviceClass),
    )
  return (
    <>
      <Link href="/jobs">Все задания</Link>
      <Heading title={d.title}>
        <State published={published} />
      </Heading>
      <ErrorBox message={r.error} />
      {r.stale && <SnapshotStatus lastSuccessAt={r.lastSuccessAt} stale />}
      <div className="desk-assignment">
        <div>
          <small>Назначение</small>
          <strong>
            {d.executorId} · {d.requestedUnits} ед. работы
          </strong>
        </div>
        <div>
          <small>Оформил</small>
          <strong>
            {r.data.people?.[d.createdBy] ?? 'Участник приложения'}
          </strong>
        </div>
        {published && (
          <div>
            <small>Передал на публикацию</small>
            <strong>
              {r.data.people?.[d.updatedBy] ?? 'Участник приложения'}
            </strong>
          </div>
        )}
      </div>
      {!published && <section className="next-action">
        <div><h2>Черновик сохранён</h2><p>{publish ? 'Проверьте данные и опубликуйте задание. После публикации появится состояние доставки.' : 'Вы можете проверить и изменить данные. Для отправки требуется разрешение на публикацию.'}</p></div>
        {publish ? <button className="primary" onClick={() => setAction('publish')}>Опубликовать</button>
          : s.role === 'owner' && <Link href="/users">Настроить права</Link>}
      </section>}
      {published && d.publishedEventId && s.scopes.includes('events:read') && (
        <JobDelivery
          draftId={id}
          eventId={d.publishedEventId}
          showConsumer={s.scopes.includes('deliveries:read')}
          publication={r.data.publicationStatus}
          onRefresh={r.refreshMetadata}
          active={active}
        />
      )}
      <section className="panel form">
        <div className="paneltitle">
          <h2>Карточка задания</h2>
          <small>Версия {d.revision}</small>
        </div>
        <dl className="facts">
          {[
            ['Создано', date(d.createdAt)],
            ['Job ID', d.jobId],
            ['Приоритет', serviceClassName(d.serviceClass)],
            ['Изменено', date(d.updatedAt)],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <details>
          <summary>Поток и хеш задания</summary>
          {[
            ['Хеш входного задания', d.taskDigest],
            ['Производитель', d.producer],
            ['Поток', d.streamId],
            ['Приложение', d.appId],
          ].map(([key, v]) => (
            <div key={key}>
              <h3>{key}</h3>
              <Copy value={v} />
            </div>
          ))}
        </details>
        {published && (
          <details className="publication">
            <summary>Подробности публикации</summary>
            <h3>Публикация зафиксирована локально</h3>
            <p>
              {r.data.publicationStatus &&
                {
                  PENDING_SIGNATURE: 'Производитель готовит подпись.',
                  READY_TO_SEND: 'Событие подписано и ожидает отправки.',
                  ADMITTED: 'Publisher принял подписанное событие.',
                  CONFIRMED: 'Производитель подтвердил отправку.',
                  ATTENTION_REQUIRED: 'Отправка требует проверки оператора.',
                }[r.data.publicationStatus.outboxState]}
            </p>
            <small>Outbox · {r.data.publicationStatus?.outboxState}</small>
            {admission && (
              <section>
                <h4>Квитанция приёма publisher</h4>
                <dl className="facts">
                  {[
                    ['Принято', date(admission.acceptedAt)],
                    ['Срок доставки', date(admission.deadlineAt)],
                    ['Версия политики', admission.policyVersion],
                    ['Состояние при приёме', admission.admissionState],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            <Copy value={d.publishedEventId ?? ''} />
            {s.scopes.includes('events:read') && d.publishedEventId && (
              <Link href={'/events/' + d.publishedEventId}>
                Открыть событие
              </Link>
            )}
            <button onClick={r.refresh}>Проверить состояние</button>
          </details>
        )}
        {!action && (
          <div className="actions">
            {mayWrite(s) && (
              <>
                {published ? (
                  <Link href={'/jobs/' + id + '/copy'}>Создать на основе</Link>
                ) : (
                  <>
                    <Link href={'/jobs/' + id + '/edit'}>Изменить</Link>
                    <button
                      className="danger"
                      onClick={() => setAction('delete')}
                    >
                      Удалить черновик
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        )}
        {action && (
          <form
            className="confirm"
            id="job-confirmation"
            onSubmit={(e) => {
              e.preventDefault()
              const remove = action === 'delete'
              void w.run(
                'jobs/drafts/' +
                  id +
                  (remove ? '?expectedRevision=' + d.revision : '/publish'),
                remove ? z.unknown() : receipt,
                remove ? 'DELETE' : 'POST',
                remove ? undefined : { expectedRevision: d.revision, reason },
                () => {
                  if (remove) void router.push('/jobs')
                  else {
                    setAction('')
                    setReason('')
                    r.refresh()
                  }
                },
                remove
                  ? {
                      'x-operation-reason':
                        "UTF-8''" + encodeURIComponent(reason),
                    }
                  : {},
              )
            }}
          >
            <h3>
              {action === 'delete'
                ? 'Подтвердите удаление'
                : 'Подтвердите публикацию'}
            </h3>
            {action === 'publish' ? (
              <>
                <p>Подписанное задание будет передано в очередь отправки. После публикации изменить или удалить его нельзя.</p>
                <dl className="facts"><div><dt>Задание</dt><dd>{d.title}</dd></div><div><dt>Исполнитель</dt><dd>{d.executorId}</dd></div><div><dt>Объём работы</dt><dd>{d.requestedUnits}</dd></div><div><dt>Приоритет</dt><dd>{serviceClassName(d.serviceClass)}</dd></div></dl>
                <details><summary>Сеть и подписываемые данные</summary>
                <p>
                  Сеть {c.chainId} · Registry {short(c.registry)} · эпоха{' '}
                  {d.producerEpoch}
                </p>
                <h3>Производитель</h3>
                <Copy value={d.producer} />
                <h3>Поток</h3>
                <Copy value={d.streamId} />
                <p>Класс обслуживания {d.serviceClass}</p>
                <pre>
                  {JSON.stringify(
                    {
                      jobId: d.jobId,
                      executorId: d.executorId,
                      taskDigest: d.taskDigest,
                      requestedUnits: d.requestedUnits,
                    },
                    null,
                    2,
                  )}
                </pre>
                </details>
              </>
            ) : (
              <p>Черновик «{d.title}» будет удалён. Восстановить его этой командой нельзя.</p>
            )}
            <Field title="Причина">
              <input
                required
                maxLength={500}
                value={reason}
                disabled={w.uncertain}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <ErrorBox message={w.error} />
            <div className="actions">
              <button
                className={action === 'delete' ? 'destructive' : 'primary'}
                disabled={w.busy}
              >
                {w.uncertain ? 'Повторить команду' : 'Подтвердить'}
              </button>
              {!w.uncertain && (
                <button type="button" onClick={() => setAction('')}>
                  Отмена
                </button>
              )}
            </div>
          </form>
        )}
      </section>
    </>
  )
}
