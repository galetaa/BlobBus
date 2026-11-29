import Link from 'next/link'
import { JobDelivery } from './job-delivery'
import { useRouter } from 'next/router'
import { useState } from 'react'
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
import { Copy, ErrorBox, Field, Heading, Loading, State } from './shared'

type Props = { s: Session; c: Catalog }
function mayWrite(s: Session) {
  return (
    ['owner', 'operator'].includes(s.role) && s.scopes.includes('jobs:write')
  )
}
const list = z.object({
  items: z.array(draft),
  totalMatched: z.string(),
  snapshotAt: z.string(),
  nextCursor: z.string().optional(),
})
export function JobList({ s, c }: Props) {
  const router = useRouter(),
    search = String(router.query.search ?? ''),
    state = String(router.query.state ?? ''),
    cursor = String(router.query.cursor ?? '')
  const [term, setTerm] = useState(search)
  const query = new URLSearchParams(
    cursor
      ? { cursor }
      : {
          appId: c.appId,
          limit: '50',
          ...(search ? { search } : {}),
          ...(state ? { state } : {}),
        },
  )
  const result = useRead(
    () => call('jobs/drafts?' + query, list),
    query.toString(),
  )
  const href = (search: string, state: string, cursor?: string) => ({
    pathname: '/jobs',
    query: {
      ...(search ? { search } : {}),
      ...(state ? { state } : {}),
      ...(cursor ? { cursor } : {}),
    },
  })
  return (
    <>
      <Heading title="Задания">
        <Link href="/overview">Как проверить доставку?</Link>
        {mayWrite(s) && (
          <Link className="primary" href="/jobs/new">
            Создать черновик
          </Link>
        )}
      </Heading>
      <section className="panel">
        <div className="paneltitle">
          <h2>Локальный каталог</h2>
          <button onClick={result.refresh}>Обновить</button>
        </div>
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
          <Field title="Состояние">
            <select
              value={state}
              onChange={(e) => void router.push(href(term, e.target.value))}
            >
              <option value="">Все состояния</option>
              <option value="DRAFT">Черновики</option>
              <option value="PUBLISHED">Опубликованные</option>
            </select>
          </Field>
          <button>Найти</button>
        </form>
        <ErrorBox message={result.error} />
        {!result.error && !result.data && <Loading />}
        {result.data && (
          <>
            {result.data.items.length ? (
              <ul className="rows">
                {result.data.items.map((d) => (
                  <li key={d.draftId}>
                    <Link href={'/jobs/' + d.draftId}>
                      <strong>{d.title}</strong>
                      <small>{d.jobId}</small>
                    </Link>
                    <State published={d.state === 'PUBLISHED'} />
                    <time>{date(d.updatedAt)}</time>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="empty">
                <h3>
                  {search || state
                    ? 'Заданий по фильтру нет'
                    : 'Заданий пока нет'}
                </h3>
                <p>
                  {search || state
                    ? 'Измените условия поиска.'
                    : 'Здесь появятся сохранённые черновики этой установки.'}
                </p>
              </div>
            )}
            <footer className="listfoot">
              Найдено {result.data.totalMatched} · Снимок от{' '}
              {date(result.data.snapshotAt)}{' '}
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
      <Heading title={edit ? 'Изменить черновик' : 'Новый черновик'} />
      <form
        className="panel form"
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
        <fieldset disabled={w.busy || w.uncertain}>
          <legend>Параметры задания</legend>
          {input('title', 'Название', { maxLength: 240 })}
          <div className="pair">
            {input(
              'jobId',
              'Job ID',
              {
                maxLength: 64,
                pattern: '[A-Za-z0-9._:\\-]+',
              },
              identifierHint,
            )}
            {input(
              'executorId',
              'Исполнитель',
              {
                maxLength: 64,
                pattern: '[A-Za-z0-9._:\\-]+',
              },
              identifierHint,
            )}
          </div>
          {input(
            'taskDigest',
            'Хеш входного задания',
            {
              pattern: '0x[0-9a-f]{64}',
              placeholder: '0x и 64 шестнадцатеричных символа',
            },
            'Введите 0x и 64 шестнадцатеричных символа в нижнем регистре.',
          )}
          {input(
            'requestedUnits',
            'Единицы работы',
            {
              pattern: '[1-9][0-9]{0,19}',
              maxLength: 20,
            },
            'Введите целое положительное число без начальных нулей.',
          )}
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
          <Field title="Класс обслуживания">
            <select
              value={kind}
              onChange={(e) => setKind(Number(e.target.value))}
            >
              {l.serviceClasses.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </Field>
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
        <button className="primary" disabled={w.busy}>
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
}: Props & { id: string; mode?: string }) {
  const router = useRouter(),
    r = useRead(
      () => call('jobs/drafts/' + encodeURIComponent(id), detail),
      id + ':' + (mode ?? ''),
    ),
    w = useWrite(s.csrfToken)
  const [action, setAction] = useState(''),
    [reason, setReason] = useState('')
  if (r.error) return <ErrorBox message={r.error} />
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
      {published && d.publishedEventId && s.scopes.includes('events:read') && (
        <JobDelivery draftId={id} eventId={d.publishedEventId} showConsumer={s.scopes.includes('deliveries:read')} publication={r.data.publicationStatus} onRefresh={r.refreshMetadata}/>
      )}
      <section className="panel form">
        <div className="paneltitle">
          <h2>Карточка задания</h2>
          <small>Версия {d.revision}</small>
        </div>
        <dl className="facts">
          {[
            ['Job ID', d.jobId],
            ['Исполнитель', d.executorId],
            ['Единицы работы', d.requestedUnits],
            ['Класс обслуживания', d.serviceClass],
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
          <div className="publication">
            <h3>Публикация зафиксирована локально</h3>
            <p>{r.data.publicationStatus && {
              PENDING_SIGNATURE: 'Производитель готовит подпись.',
              READY_TO_SEND: 'Событие подписано и ожидает отправки.',
              ADMITTED: 'Publisher принял подписанное событие.',
              CONFIRMED: 'Производитель подтвердил отправку.',
              ATTENTION_REQUIRED: 'Отправка требует проверки оператора.',
            }[r.data.publicationStatus.outboxState]}</p>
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
              <Link href={'/events/' + d.publishedEventId}>Открыть событие в reader</Link>
            )}
            <button onClick={r.refresh}>Проверить состояние</button>
          </div>
        )}
        {!action && (
          <div className="actions">
            {!published && publish && (
              <button className="primary" onClick={() => setAction('publish')}>
                Опубликовать
              </button>
            )}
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
              </>
            ) : (
              <p>Черновик {d.jobId} будет удалён из SQLite.</p>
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
